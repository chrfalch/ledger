# Ledger v2 production readiness, 19 December 2026

## v2.0 decision after follow-up

Ready for everyday planning on the trusted fleet, including parent-reviewed
patch transfers. The combined suite passed 649 tests with no skips, including
the Gradle fixture and remote encrypted restore. Canvas smoke tests and
TypeScript checks passed. No live execution authority is granted by this decision.

- **D.15** passed the shared-installation transfer, revocation and competing
  writer checks. [Enrolment](../v2/client/README.md) is explicit per tree.
  Upgrade every writer before binding. Existing trees retain their planning
  permissions. No live tree was enrolled during qualification.
- **D.16** passed a disposable contention and recovery trial. Two tasks
  competed for the last slot. The signed receiver checked the reservation
  and operator mandate. A lost receipt and ownership transfer yielded no
  duplicate pickup. The witness and operator confirmation were local fixtures.
- **C.5** now attributes 15 tokens to A and 16 to B in the original example.
  Ambiguous descendant usage makes branch coverage partial and blocks hard
  cost decisions. Changes still offline cannot be observed by the hub.

### Deferred to v2.1

Keep subscription balancing (D.2), private sharing across trust boundaries
(D.5) and protected delivery (D.8) disabled pending independent account
binding, verified identity and browser isolation, and forge enforcement
respectively. These are qualification targets, without a promised ship date.

## Original audit findings

Independent review of `3d70158` against LLPs 0009–0012, followed by local
reproduction and read-only repository inspection. Continue trusted planning
and parent-reviewed patch transfers. Keep privileged execution and protected
delivery disabled until their separate checks pass.

## Ownership and admission

- **D.15** — The workspace grant verifies an installation in
  `v2/server/planning-grant.ts`. A signed report can update the visible stage
  independently of the succession generation in `v2/ownership/signed.ts`.
  A planning report alone cannot establish execution authority. Test two
  sessions sharing an installation after succession. Reject former-owner
  coordinator effects even with a fresh item revision. Keep normal edits available.
- **D.16** — The portable receiver in `v2/ownership/portable.ts` supplies
  membership and successor checks. It lacks the reservation and operator
  confirmation callbacks required by the signed receiver. Those operations
  currently fail closed. Race two signed clients for one slot, interrupt the
  winner before receipt and transfer ownership. Require one held claim and
  no second launch.

## Metering

- **C.5** — The history traversal in `v2/meter/store.ts` follows any recorded
  parent edge and includes every row for a discovered child. In a disposable
  fixture a child recorded 15 tokens under A and 16 under B. Each tree reported
  31. This requires changing attribution across attempts. No live misbilling was
  established. Test retries, missing parents and offline gaps before relying on
  totals for moved work.
- **C.6** — Three failed attempts across two installations and two runs using
  the same local attempt name produced one reported failure. Missing usage on
  the second installation was hidden. Fixed in `b62151e`. New hub events retain
  the uploader. Read-only access leaves older databases intact. The first event
  upload adds the nullable column transactionally. Historical rows without
  installation evidence count as unmetered. Attempt names may repeat in
  summaries when distinct attempts share a name.

## Protected delivery

GitHub branch metadata for `chrfalch/ledger` returned `protected: false`
and the effective branch rules endpoints returned empty lists for both
`main` and `feature/ledger-v2`. PR 340 was a draft targeting main at
`3d70158`. These observations describe the inspected revision only.
No protection settings or PR states were changed.

D.8 remains blocked. The [forge decision tests](../v2/forge/forge.test.ts)
exercise retargeting, approval revocation, changed checks and lost replies
in disposable fixtures. They cannot establish live enforcement at merge
time. Require independent proof for each destination, head, approval and
queue transition before qualifying single, stacked or separate PR delivery.

## Build and transfer evidence

**E11** used an isolated clone of React Native at
`94aee19ac970738bb3740af49295f42cea8c19e2`. The four ZIPs from
[push run 46116932134](https://github.com/facebook/react-native/actions/runs/46116932134)
matched the recorded commit, sizes and SHA-256 digests.

| Input | Artifact ID | SHA-256 |
| --- | --- | --- |
| npm package | 15252842813 | `b2fe68aa2f858b292048c4d9f1688523732960f17c7f692f9933e185c124f1d7` |
| Maven | 15252448989 | `e4ae2ff9aea950bb158ce12053264afd790bf9cc5062d0cda7e9582eb036d06a` |
| ReactNativeDependencies Debug | 15252530204 | `0316847f41fd2482d57cf9d2ae7ff776677a2f3ec813ecb3933d444f79948805` |
| ReactCore Debug | 15251629576 | `abee57d44c7c6bd439f1ceae9af422a43140fec20ef4ba96afb32a445699943e` |

The trial unpacked the packaged React Native dependency directly into
HelloWorld, pinned hermes-compiler 260318099.0.8 and ran the stock iOS
code generation step. The toolchain used isolated caches and output paths.

- Android Debug, arm64-v8a, compile SDK 37, CMake 3.22.1. Dependency insight
  confirmed react-android 1000.0.0-94aee19ac. The offline rebuild matched the
  first APK byte for byte. SHA-256 was
  `b6a7ea0bd064b16df32d6c83bf2aeb5d983bf18a5120e8e0724382cba66d992b`.
- CocoaPods Debug, unsigned arm64 simulator app, SDK 27.2.
  `org.reactjs.native.example.HelloWorld` embedded React, ReactNativeDependencies
  and hermesvm. The executable SHA-256 was
  `957ccfa42dc660be359c2b031f59b8a436ed312298e43beb221187c23f4e5eb8`.
- Direct Gradle and Xcode invocation establishes compilation only. No device
  launch, SwiftPM build or automated Ledger cleanup receipt was tested.

**D.14** used a single remote assignment on M5 Pro 2 to implement and run
the staged patch exporter at base `3d70158`. M5 Pro 1 pulled exactly
`v2/worktrees/export.ts` and `v2/worktrees/export.test.ts` over SSH.
Patch SHA-256 was `a99a64ba9c1abe68fe35d31ea71a2a448d4e789a5665b0ceac0e7751a1a1f968`.
Both staging and replay produced tree `20f5f0e8380d2f0b1266c783a2ade82c6165aa65`,
also the tree of parent-reviewed commit `74f8321`. The parent subsequently
isolated test setup from the caller’s Git checkout. The worker sent the
digest and tree separately. This establishes transfer integrity for a
trusted worker. Independent worker subscription identity remains open.

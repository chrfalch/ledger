# Draft delivery rehearsal

Run `node --import tsx --test v2/delivery/*.test.ts` from the repository root.
For the end-to-end example alone, run `node --import tsx --test v2/delivery/combined.test.ts`.

The [LLP 0011](../../llp/0011-ledger-v2-implementation.plan.md) D2a rehearsal
uses a temporary Git repository and local SQLite files. It never contacts a
forge or uses a real account.

1. A trusted local writer creates a run-specific integration ref. The first
   child loses its push reply. Recovery checks the ref before the second
   child builds on the first.
2. The reviewer checks out the combined commit detached and runs both tests.
   The evidence store copies the diff and test output to a separate local
   replica before publishing the manifest.
3. The draft helper checks the grant, current refs and review evidence.
   The simulated forge accepts the draft but drops the response. After the
   checkout disappears, the reviewer can still read the evidence and
   reconcile the same draft number twice without creating another draft.

A missing receipt leaves an uncertain attempt unresolved. The fixture has
no automatic retry for publication. Real credential delegation, protected
refs, off-host encrypted storage and independent forge receipts still need
qualification. A draft alone never authorises a merge or cleanup.

## Retirement after a confirmed merge

The separate retirement rehearsal starts with synthetic merge evidence.
It checks child inclusion after a squash, binds operator consent to a dry
run and tests both Keep and Retire. A returning owner resumes interrupted
cleanup and the parent reconciles child reports before archival.

The owner journal defaults to in-memory SQLite. Pass a dedicated disk
connection to reopen it after interruption. Tests reconstruct the owner
after archiving, removing a worktree, deleting a branch or losing an
acknowledgement. The hub and Git state remain synthetic and in memory.
The tests do not cover a machine crash between an effect and its checkpoint.

## Execution filter trial

[Draft #370](https://github.com/chrfalch/ledger/pull/370) combined source
matching from M5-2 and controls on M5-1. T3 dispatched both agents. The
parent transferred the matching code from the reply, integrated both
commits, ran typechecking, three matching tests and Chromium smoke tests
on an export of `98efa0d`, then opened the draft against the v2 branch.

The parent sent its diff and test log over SSH to temporary storage on
M5-2, checked both hashes, retrieved both files and removed the remote
copy. The files passed checksum verification after removal and the local
evidence store returned both after reopening. This is a transfer check.
Both SQLite copies remained on M5-1 and both machines stayed online.

No operator intervention was requested between dispatch and draft creation.
Manual source transfer and board reporting were still required. The run
did not exercise automatic publication, independent worker attestation or
a matched v1 comparison.

## Preparing a T3 draft handoff

The combined test passes the actual Git refs, diff and successful test
output digest to `prepareDraftHandoff` before simulating publication.
It requires current branch and destination names even when both commit IDs
still match. A successful payload carries `publish: false`. The receiving
parent must still verify authority and recheck the refs before acting.

## D.7 · Combined review, restart and Git inclusion

The combined fixture rechecks the exact reviewed handoff immediately
before publication, including diff bytes, passing test evidence, both
refs and the destination. The draft trial reserves the repository and
branch before dispatch. A lost reply leaves this pair held even if a new
request changes run or operation. There is no automatic release, including
after a confirmed draft. Use a fresh branch for a different run. This
assumes one current hub database with the new records. Older attempts
without target records and stale hub backups are outside the guarantee.

For the retirement rehearsal, supplying a trusted local `mirror` to
`RetirementHub` adds a read-only Git check to the simulated guards.
It checks the child tip, retained reviewed head, ancestry and destination
at the dry run, when accepting a Retire decision and before simulated
cleanup, including owner recovery. The dry run pins the merge and inclusion
proof. An owner acknowledgement must match its archived report, operation
and owner generation. A retired child needs a matching report receipt at
the parent before parent archival. The restart trial reopens the SQLite
owner journal while the simulated hub and archive store remain available. No fetch or Git
deletion is performed by this check. A trusted caller still has to bind
the repository identity and current destination and confirm the forge's
merge record, especially for squash and rebase. Ancestry does not prove
that later commits preserved all the child's changes. Keep the separate
checks for clean worktrees, operator approval and owner archive receipts.

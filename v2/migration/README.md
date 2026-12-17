# M1 inventory rehearsal

Run `node --import tsx --test v2/migration/*.test.ts` from the repository root.
Use only trusted, disposable v1 stores and ordinary Git clones created for the
test under the system temporary directory. The path checks catch mistakes.
They do not sandbox Git or protect against concurrent filesystem changes.

Supply the frozen remote tip or its local bare repository, all known replicas,
and their local alias and evidence paths. Include offline former writers.
A clean inventory describes the supplied fixtures only. An empty blocker list
does not prove that every replica was discovered or authorise cutover.

The inventory classifies archives and resolves references without importing
records. It leaves the live store, writer permissions and v2 authority unchanged.

## Round-trip rehearsal

The same command runs a disposable import into the SQLite planning store.
The test derives IDs from the original place, repository and entry name,
checks the rendered task and dependency projection, then publishes the
closed database by rename. An interrupted import leaves only a staging
file. An abandoned prerequisite blocks publication.

The recovery case backs up the closed database and keeps original v1 bytes
separately for metadata outside the canvas model. It accepts one new
backlog task, loses the working database, restores the older snapshot and
replays the journal twice. Reverse export checks the frozen view and pending
effect count before writing to a fresh directory. The v1 reader then checks
the new task, dependency bindings, aliases and evidence against the expected
state. Original records must match byte for byte.

This test supports one known change to the baseline, a new bare client
task. Archived outcomes stay in the retained records. The canvas does
not grant execution rights or restore live claims. The fixture has no
workers, uses a local backup and an in-process expected view, and simulates
the outstanding-effect count. It does not establish off-host recovery,
writer exclusion, arbitrary reverse conversion or cutover readiness.

## Two-machine planning recovery

Run `LEDGER_TRIAL_MINI2=1 node --import tsx --test v2/migration/offhost.test.ts`
on the trusted fixture host with the verified SSH alias `mini2`. Without the
flag only the in-memory transport runs. The remote receives two AES-GCM
packets in a fresh private temporary directory and returns SHA-256 checksums.
The first packet holds a planning snapshot and the second binds one newer
create operation to that snapshot. After deleting the original database the
trial retrieves both, replays twice and compares the entire space view.

The controller retains key material and expected hashes in memory. This
tests database loss only. SSH checksums do not prove power-loss durability.
The trial does not supply key escrow, continuous replication or failover.

## Returning replicas

Use `reconcileLocalFiles` on a frozen, disposable inventory. Include the
source checkout among the replicas. Declare every local alias file and
evidence directory explicitly. Omission means the replica has none.
The caller first preserves pending edits in Git, resolves divergence and
brings every clone to the same frozen tip. The rehearsal exercises this
with a returning former writer and a failed push.

The helper writes a fresh candidate directory beneath the fixture root.
It combines aliases and evidence, checks digests, then reruns inventory
against the pinned tip. Conflicting files, alias cycles or remaining
blockers prevent acceptance. The caller owns cleanup of a successful
candidate. The helper never pushes, modifies the sources or enables v2.

## Workflow comparison for a one-time migration

Run `node --import tsx v2/migration/outcomes.ts` on the development checkout.
It recaptures the pinned B1 baseline, checks R1 drift and prints one JSON row
per scenario. The command exits unsuccessfully on a failed assertion. A
successful run only validates the rehearsal.

Seven cases exercise parts of the SQLite admission and pickup path. The
target refusal is injected, expiry uses explicit cancellation, and the
restart before launch occurs before pickup. Withheld proof simulates an
unresolved outcome without advancing a real deadline. Reconcile a lost
reply before repeating pickup. The recording adapter cannot start T3.
Invalid account settings have placement-only coverage. Local arrival,
in-place start, runtime-mode refusal and missing T3 lack equivalent v2
local adapter trials.

An agent can coordinate a single migration using the inventory, comparison
and recovery checks. Record the frozen revision, every writer and local
file source, unresolved differences, and the verified restore point.
Keep the source intact until reverse export and recovery have been checked.
These fixtures do not implement a live importer. Live launch recovery,
subscription identity, full record fidelity and any required protected
merge routes remain separate decisions before switching writers.

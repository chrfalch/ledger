# LLP 0011 R2 enrolment and hub loss rehearsal

Use two private disposable directories on separate machines, the same checkout
revision with dependencies installed, and Node 26 (tested with 26.13.1).
Run from the checkout root on each. Use a fresh worker and hub per trial.
No network listener, account, board, process launcher or real task is involved.

```sh
umask 077
trial=$(mktemp -d)
rehearse() { node --import tsx v2/recovery/main.ts "$@"; }
```

1. On M5 Pro 2 run `rehearse worker "$trial/worker"`. Transfer only
   `worker/enrollment` to M5 Pro 1 as `$trial/enrollment` over a trusted
   channel. Keep the receipt signer on M5 Pro 2.
2. On M5 Pro 1 run `rehearse prepare "$trial/hub" "$trial/enrollment"`.
   Save the printed digest independently. Securely escrow a copy of
   `hub/escrow` offline outside the hub, separate from the worker and
   ciphertext. It contains the AES key and trusted verifier. Keep it private.
   The hub verifies two synthetic installation proofs, revokes the first,
   checks refusal, then stages registration and reservation for the second.
3. Simulate disconnection by withholding the transfer. On the hub run
   `rehearse confirm "$trial/hub" /dev/null`. Expect invalid proof, nonzero
   exit and no `hub/recorded`. The local SQLite witness alone cannot publish.
4. Transfer `hub/packet` to M5 Pro 2 as `$trial/incoming`. Set `digest` on
   M5 Pro 2 to the exact hex value from step 2 via a trusted channel.
   Run `rehearse store "$trial/worker" "$trial/incoming" "$digest" > "$trial/receipt"`.
   Repeat to recover a lost reply. Keep the receipt and checkpoint on M5 Pro 2.
5. Copy the receipt back to M5 Pro 1 as `$trial/receipt`. Run
   `rehearse confirm "$trial/hub" "$trial/receipt"`. Retain the JSON evidence.
   The sole simulated effect is an exclusive local recording. No pickup,
   attempt, launch or arrival occurs.
6. Take the disposable hub offline. On a clean replacement use the setup above.
   Bring back `worker/checkpoint`, `receipt` and the separately escrowed
   `escrow` into the new trial directory. Run
   `rehearse restore "$trial/restored" "$trial/escrow" "$trial/checkpoint" "$trial/receipt"`.
   Compare the entire output with step 5. Restore opens the real journal,
   checks both history chains, the queued operation, active subscription row
   and revoked installation, and performs no dispatch. Discard any failed
   restore directory. Remove disposable copies and keys after the trial.

## Scope

One immutable checkpoint covers both unpublished commits through sequence 2.
The closed SQLite files use the fixture's default rollback journal mode.
AES-256-GCM authenticates the images with trial and sequence as associated
data. The worker checks the paired digest, exclusively writes, syncs and
rereads the ciphertext before signing its digest and context with Ed25519.
Confirmation checks the receipt, decrypts and compares both local files.
An identical retry reuses the recording. Use a single operator and no
concurrent writers. Treat local staging files as private and unpublished.

This assumes honest paired hosts, authenticated manual transfer, independent
key custody and storage that honours sync. A receipt attests to storage at
signing time only. Installation proofs are single-trial fixtures, with no
ongoing device authentication. There is no multi-append replication, writer
takeover, independent key recovery service or protection against simultaneous
loss of both hosts. This exercises the recording path only. It does not
enable shared execution or satisfy the live arrival requirement.

Run `node --import tsx --test v2/recovery/checkpoint.test.ts` for local
fault injection and `node_modules/.bin/tsc -p v2` for type checking.

## Physical rehearsal on 2026-12-16

M5 Pro 1 prepared a disposable journal. M5 Pro 2 generated the receipt
key and stored the encrypted checkpoint. Both used the same checksum-verified
Node executable and bundled CLI, transferred over SSH with host-key checking.
An empty receipt prevented confirmation. Storing the same packet twice
returned identical receipts. After confirmation we moved the escrow file
aside, removed the disposable hub directory on M5 Pro 1 and retrieved the
checkpoint from M5 Pro 2. A clean restore produced byte-identical evidence
for the operation, installation, revocation, receipt and subscription pin.

Trial ID was `1d133860-67a5-4505-bc89-fe6523c55936`. The escrow copy stayed
on M5 Pro 1. This tested loss of the database directory while the key
remained available. It did not test loss of the entire machine. Both
temporary workspaces were removed after comparison.

## D.6 · Repeatable recovery across two hosts

Run from the repository root on M5 Pro 1. The second command requires
the existing trusted SSH alias `mini2` for M5 Pro 2 and matching platforms.

```sh
node --import tsx --test v2/recovery/*.test.ts v2/ownership/restore.test.ts
LEDGER_D6_M5_2=1 node --import tsx --test v2/recovery/offhost.test.ts
```

The off-host test verifies the copied runtime and bundle, loses a receipt,
reopens the worker, confirms the identical checkpoint twice, then removes
the disposable hub. Escrow stays outside that directory on the first host.
The retrieved checkpoint must restore the original evidence. A missing
receipt prevents both confirmation and restore. Temporary files on both
machines are removed on normal test teardown.

The offline reconciliation trial keeps a reservation held until a trusted
owner supplies a matching signed assessment. It can reconstruct an earlier
pickup without returning a launch permit or settle a confirmed non-start.
The fixture supplies the owner's public key. Keep the replacement offline
and fence the old hub before permitting any new work.

The separate ownership snapshot trial rejects stale and forked images
against a current, independently retained pin. It checks the original
operation, generation, owner and mandate accounting after restore.
The pin and image are separate inputs. This trial does not replicate the
ownership store with the execution checkpoint, recover lost escrow or
provide automated failover.

### Combined D.6 checkpoint and reconciliation fence

The off-host test above now stages a single encrypted packet containing the
execution journal and witness, a planning task with an operator decision,
prior usage, and both review evidence stores. The fixture closes every
database under a single writer before reading its bytes. A pending WAL or
rollback journal, or any image change at confirmation, withholds the
acknowledgement. The combined format has its own authenticated context.
The original two-file CLI rehearsal remains supported.

After losing the primary, the trial checks the original continuation token,
decision, evidence digest and usage totals on a replacement. A separate
SQLite witness retains the receipt, owner verification key, holder directory
and generation. The primary is frozen. Exactly one replacement can take
over for that receipt. A resurrected primary, an incorrect owner key or a
second takeover cannot reconcile. The reservation remains held until the
signed non-start assessment. Retrying settlement and replaying usage have
one effect each.

The independent witness and escrow survive the simulated loss on the test
host. The fence protects the trial's reconciliation entry point only. It
assumes trusted local paths and cooperative callers. It cannot stop direct
database writes, and the trial does not cover hot snapshots, concurrent
service failover or loss of the authority store. The signed ownership store
still has its own restore test. Running without the environment opt-in
exercises the storage worker locally in a separate process.

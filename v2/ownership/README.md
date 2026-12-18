# E8 · One owner across repositories

This is a trusted local rehearsal with a separate disposable SQLite file per
parent. Use synthetic text only. Actor names simulate identities. Anyone
with file access can act as the operator. There is no authentication,
execution, remote delivery, answer submission or connection to live tasks.

Run from the repository root. Replace the actor prefix with the appropriate
session name. Each write after initialization takes the exact revision and
generation from the last read. A relay targets one listed repository or
`*` for the whole tree. Instruction and question IDs are their event revisions.

```sh
trial=$(mktemp -d)
ownership_trial() { node --import tsx v2/ownership/cli.ts "$trial/tree.sqlite" feature "$@"; }
ownership_trial init parent expo/expo facebook/react-native
ownership_trial helper 1 1 relay '*' 'Coordinate both releases'
ownership_trial parent 2 1 ack 2
ownership_trial parent 3 1 ask 2 'Which release?'
ownership_trial operator 4 1 lost parent
ownership_trial show
ownership_trial helper 5 1 relay expo/expo 'Recheck SDK defaults'
ownership_trial operator 6 1 succeed helper
ownership_trial helper 7 2 ack 2
ownership_trial helper 8 2 ack 6
ownership_trial operator 9 2 decision 4 SDK55
ownership_trial helper 10 2 outcome 2 'Recorded both targets'
ownership_trial show
```

The last read leaves instruction 6 open. Loss fences the old writer
immediately. Succession requires an explicit operator choice and fresh
acknowledgements of pending instructions. Every question must have a
decision reference before recording an outcome. Store only an opaque
reference to an external decision, never an answer or credential.

SQLite serializes writes. Repeating the exact command with its original
revision in the same generation returns the current view without appending
an event. After a conflict or transfer, read again and reconsider the
changed instructions. Neither reading nor acknowledgement triggers work.

Run `node --import tsx --test v2/ownership/*.test.ts` for regression tests.

## E8 and D3 · Ownership at remote pickup

Run `node --import tsx --test v2/integration/remote-pickup.test.ts` to
rehearse alpha admitting work for beta with a shared parent covering
`example/app` and `example/sdk`. The two roles use disposable SQLite
files on one machine. No network access or worker launch is involved.

Use [reserveOwned, pickupOwned and recoverOwned](../integration/owned-pickup.ts)
together. Pass the trusted ownership database path and the root, owner,
generation and revision from the latest `show`. The wrapper acquires the
ownership writer lock before the execution journal lock and holds it through
witness publication. The ownership transaction changes no records. Admission
and pickup require fresh acknowledgement of all pending instructions in the
current generation and decisions for all unanswered questions, across both
repositories. An acknowledgement does not record completion.

The immutable journal caller includes a random tree incarnation, root,
generation and owner. Older ownership fixtures without an incarnation can
still be inspected but cannot admit work through this wrapper. After a lost
reply, reopen the journal and inspect the original generation with
`recoverOwned`. A successor can inspect predecessor work. Queued and
uncertain reservations keep their task and subscription until independent
reconciliation. Never resubmit an uncertain operation as a fresh launch.

The wrapper assumes a trusted coordinator controls the owner file and
validates task membership. The file lock cannot authenticate a remote caller
or prevent direct use of the lower-level synthetic journal. Real identity,
transport and lost-machine recovery remain separate qualification steps.

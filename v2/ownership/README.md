# E8 · One owner across repositories

The original unsigned CLI is a trusted local rehearsal with a separate disposable SQLite file per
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
uncertain reservations keep their task and subscription until
reconciliation. Never resubmit an uncertain operation as a fresh launch.

The wrapper assumes a trusted coordinator controls the owner file and
validates task membership. The file lock cannot authenticate a remote caller
or prevent direct use of the lower-level synthetic journal. Real identity,
transport and lost-machine recovery remain separate qualification steps.

## Signed E8 rehearsal

[LLP 0012](../../llp/0012-agent-owned-execution.decision.md) keeps the
orchestrator independent of the harness. The signed path uses a separate
database schema. It trusts a hub-controlled roster of distinct Ed25519
session keys. It never accepts the old CLI's actor name as authentication.
The tree root, random incarnation, hub key, actor, operation, expiry,
generation, revision and edit travel together. The hub rechecks enrolment
under its SQLite lock and signs a receipt bound to the request. A read
uses a new request and never transfers ownership.

Run `node --import tsx --test v2/ownership/*.test.ts` to exercise the
handover, including an isolated CLI exchange with an empty environment.
To build a standalone Node 26 client and receiver, run
`node_modules/.bin/esbuild v2/ownership/portable.ts --bundle --platform=node --format=esm --outfile=owner.mjs`.
Keep the following files in separate private directories on their respective
hosts. Use only synthetic instructions and a trusted confidential transfer
channel. Signatures do not encrypt the content.

1. Each participant runs `node owner.mjs key session.pem` locally. The
   hub separately generates `hub.pem`. Exchange only public keys through
   an independently authenticated channel. Use a fresh session key for
   each actor and never give the operator key to an agent.
2. The trusted test host prepares a roster of the form below and runs
   `node owner.mjs init tree.db hub.pem roster.json > address.json`.
   Distribute only the pinned address to clients. Never share the database.
3. A client creates a read with
   `node owner.mjs request address.json helper session.pem > request.json`.
   Transfer the request to the hub, run
   `node owner.mjs receive tree.db hub.pem roster.json request.json > reply.json`
   and return the reply. The client runs
   `node owner.mjs inspect address.json request.json reply.json`.
4. For an edit append the path of an edit file to the request command.
   Use the most recent revision and generation. For example, a relay can
   use `{"revision":1,"generation":1,"action":"relay","args":["*","Check both releases"]}`.
   The owner reads, acknowledges with `ack` and the instruction number,
   then uses `ask` or `outcome` with that number and a short message.
   Retry the exact packet after a lost reply within two minutes. After
   expiry read again and check the original effect before doing anything.
   A receipt is a snapshot, never a permit.

```json
{
  "root": "mobile",
  "owner": "parent",
  "repositories": ["expo/expo", "facebook/react-native"],
  "members": {
    "parent": "PUBLIC_SPKI_DER_BASE64",
    "helper": "ANOTHER_PUBLIC_KEY",
    "operator": "SEPARATE_TEST_OPERATOR_KEY"
  }
}
```

### Conversational transfer

The hub checks the roster on each request. To trust the incoming helper
to report the operator’s answer, explicitly add
`"conversationalSuccessors": ["helper"]` to the hub roster object.
Membership alone grants no transfer rights. Removing a key revokes it.

Start with a fresh signed read by the incoming helper as in step 3.
Run `node owner.mjs preview-transfer address.json request.json reply.json`.
Show the operator the tree, repositories, old owner and proposed successor.
Ask **Transfer / Cancel** in the conversation. On cancel or no reply, stop.
Only after explicit confirmation use the exact preview digest.

```sh
node owner.mjs confirm-transfer address.json request.json reply.json helper.pem "$digest" > transfer.json
```

Exchange and inspect this packet as in step 3, using `transfer.json` in
place of `request.json`. Retry only that packet after a lost reply. The
original two-minute read window applies. On expiry inspect current state
before requesting fresh consent. A changed tree requires another preview.
The operation digest links the signed report to the preview. The agent is
trusted to report consent honestly. Ledger cannot independently establish
human presence. This receiver still refuses separate loss declarations,
operator decisions and protected effects. This is an isolated trial.

### Handoff and recovery trial (D.3)

The signed library can record an owner’s `intent` with task ID, repository,
worker session and reservation digest. The hub must independently verify
the reservation against the tree, operation ID, owner generation and
assignment. Keep that operation ID for reconciliation. A signed receipt
describes stored state and never grants permission to launch.

A worker can `report` progress. Only the current owner can settle an
assignment. After checking the actual target, permissions and outcome
with its own tools, the owner signs a `supervise` edit. Use the intent
revision, original operation ID, assigned worker and reservation digest
from the signed read. Supply an outcome and an opaque review reference.
For example, replace the placeholders in this edit before signing.

```json
{"revision":5,"generation":2,"action":"supervise","args":["2","op-trial","helper","RESERVATION_SHA256","finished","review-42"]}
```

`running` and `uncertain` retain the hold. After interruption investigate
the original attempt. Never infer a stop from a timeout or takeover.
`finished`, `stopped` and `never-started` settle the handoff once. A worker
report or previous running observation conflicts with a non-start.
The separate `reconcile` path accepts independent stop evidence when
available. Both paths preserve task review and protected approvals.

The standalone receiver can record supervision for a previously reserved
intent. Independent stop verification remains library-only. The [journal bridge](settle.ts) accepts a hub-signed resolution
or fresh read, matches the original queued snapshot and uses the journal's
idempotent pin release. A crash between the two commits leaves capacity
held until recovery. A stopped worker releases capacity without satisfying dependencies.
Only a successful finish can satisfy a prerequisite.
These are isolated trials with disposable reservations and no live agents.

### D.3 physical process test

Run `node --import tsx --test v2/ownership/probe.test.ts` with Node 26.
By default all processes run locally. On M5 Pro 1, prefix that command
with `LEDGER_D3_M5_2=1` to exercise the configured, host-key-checked
`mini2` SSH connection. This mode copies the local Node executable and
bundled supervisor to a private temporary directory, verifies both
checksums and removes the directory on completion. Both Macs must be
compatible with the same Node executable.

The test harness simulates a reservation and operator confirmations.
Separate parent processes sign the original request and the restart
read. Two invocations race for one durable attempt in the same scratch
directory. Only one insertion can run the fixed Node program. The test
withholds both responses from the parent and races two successors at the
same revision. The winner recovers the original signed result by reading
the target journal. A missing or mismatched result keeps the hold.

The trusted target supervisor generates a disposable key on the target.
It observes the hostname, working directory, Node executable and version,
sets the permission flags and records a successful exit and matching
operation output. The hub pins this key and expected assignment before
intent. The child receives no key, environment variables or database
access. Node permissions here exercise a cooperative probe. They do not
establish isolation against hostile code.

The proof identifies this exact program and invocation on a trusted host.
It does not attest an AI session, model, account, provider restrictions or
real operator consent. Replacing the scratch directory loses its local
duplicate guard. Never create a fresh directory to retry an uncertain
production handoff. No production reservation, execution or release
authority uses this test.

The supervisor pins the hub address at setup. Under the target write lock,
it checks that the signed original intent receipt matches the assignment,
observer, owner generation and time window before claiming the attempt.
This verifies a snapshot. It cannot rule out a later ownership change or
replace a live reservation check. Recovery reads the assignment by its
committed digest, restores the pinned observer key and rechecks the saved
proof. Target reads distinguish absent, conflicting, held and recorded
attempts. Only a verified matching stop allows reconciliation. The local
fault test exits immediately after the durable claim and checks that a
retry cannot execute the program.

## D.4 · Continue on request

This is a signed, disposable ownership trial. A checkpoint does not start
an agent, schedule a wake or release a worker reservation. The unsigned
CLI cannot issue these edits. Trees without a budget retain E8 behavior.

1. Before decisions, the operator signs `budget [firstExecutionAt, deadline]`
   once. Both values are decimal UTC millisecond strings. The hub must
   confirm the exact request digest through its policy. Tests supply a
   simulated confirmation. Portable receive alone cannot approve it.
2. The owner sends `checkpoint [reference]` or includes three more strings
   for progress, failed approaches and next action. Use a unique reference.
   The checkpoint pauses the tree and advances the generation. Old pending
   writes become stale. Transfer ownership to fence the old identity.
3. On request, obtain a fresh signed read and run
   `node owner.mjs check-in address.json request.json reply.json`.
   The summary shows pending acknowledgements, unanswered and unconsumed
   question revisions, held assignments and time remaining or overrun.
   Use `inspect` for the corresponding events. The client clock is advisory.
   A read cannot acknowledge, consume or resume anything.
4. The current owner acknowledges outstanding instructions again in the
   current generation. For each operator decision, send
   `consume [questionRevision, decisionRevision, decisionReference, receiptReference]`.
   The signed hub receipt records the owner's acknowledgement once. Retry
   the identical packet within its validity window after a lost reply.
   After expiry, read back the question before doing anything else.
   The event proves consumption in Ledger only. External delivery or a
   worker acting on the answer requires separate evidence.
5. Send `resume [checkpointReference]` explicitly after all decisions are
   consumed and outstanding worker handoffs reconciled. At or after expiry,
   consumption, resume, new intents and outcomes require an operator-signed,
   independently confirmed `extend [laterDeadline, uniqueReference]`.
   An extension preserves the original start and leaves a paused tree idle.

## D.9 · Bounded assignments

The signed trial accepts one operator-confirmed mandate per tree. For
example, `mandate ["2","a","org/repo","b","org/repo","c","org/repo"]`
admits up to two distinct tasks in the listed scope. Use `"*"` in the first
position for scope alone. For a timed run establish the D.4 budget before
granting the mandate. Use a fresh tree if a closed legacy instruction has
an answer without a consumption receipt. Operator-confirmed `pause`,
`unpause` and permanent `revoke` take no arguments. None release held work.

A parent uses `self` with the same arguments as `intent`, naming itself
as worker. Both require an independent reservation check at the hub.
Accounting and signed admission share the SQLite write lock. A retry
needs fresh reservation evidence and the earlier attempt must be settled.
Only a confirmed non-start can return an otherwise unused place.

For a local question append **all affected task IDs including dependents**
to `ask [instructionRevision, question]`. Omit IDs to hold the whole tree.
The owner supplies this classification and checks actual dependencies.
The check-in field `work` lists unstarted candidates to inspect, blocked
tasks, previously charged tasks for review and remaining places. Candidate
order does not set priority. Never treat the list as authority to launch.

The owner records `stop [reason, continuationConditions]` when ending a
turn. Reasons are complete, waiting, architecture, paused, revoked, deadline
and limit. The latest report is historical evidence only. Use checkpoint
for a durable pause. See the [orchestrator skill](../skills/ledger-v2-orchestrator/SKILL.md)
and [matched decision exercise](mandate-trial/README.md). No daemon,
native launch, live operator verifier or automatic reactivation is installed.

### D.16 · Portable signed admission

Use disposable files only. The trusted hub can add these fields to its
private roster. Never take the roster or its paths from the submitting client.

```json
{
  "confirmedMandateRequest": "SHA256_OF_APPROVED_REQUEST_BODY",
  "reservations": {
    "journal": "journal.db",
    "witness": "witness.db",
    "workers": { "helper": { "installation": "target", "session": "session-a" } }
  }
}
```

The test operator signs a mandate, pause, unpause or revoke edit using
`request` with the separate operator key. After independent approval of
that exact request the hub records the lowercase SHA-256 of the UTF-8
`body` string. Remove the digest after use. The digest is a fixture for
confirmation and cannot establish human presence.

Reserve through the disposable execution journal and subscription registry
first. Use the JSON array of tree incarnation, generation and owner as the
serialized caller. Include the journal's `operation` alongside `revision`,
`generation`, `action` and `args` in the client's intent or self edit. The
fourth argument is the lowercase SHA-256 of the JSON.stringify serialization
of the queued operation. The hub verifies the witnessed snapshot, worker
binding and active pin and holds the journal lock through ownership commit.
An interrupted exchange or refused edit leaves the reservation held.
Inspect and reconcile it separately. No receiver command starts a worker.

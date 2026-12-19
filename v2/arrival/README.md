# W1a worker journal experiment

The worker records a previously authorised pickup before invoking an adapter.
Only the first insertion permits a call. A crash even before that call leaves
the operation uncertain. Recovery never issues a new launch permit.

## Installed interface checked on 2026-12-16

Read-only inspection covered local CLI help and the MCP tool declarations.
No thread contents, private stores or live launch calls were needed.

- T3 CLI v0.1.16 `thread start --help` offers provider, model and options.
  It exposes neither a client request ID nor a thread runtime mode.
  The top-level `--mode` selects web or desktop. The `list`, `show` and
  `configure` help offers no lookup by launch key.
- MCP `t3_thread_launch` takes `clientRequestId` and `runtimeMode` and advises
  reusing the ID after a lost reply. Repeating a launch is an effect.
  The inspected read tools expose no authoritative mapping by that key.
  `task_status` needs a task ID from a delegation. Thread search explicitly
  has incomplete coverage.
- `t3_thread_read` reports origin, project, thread mode, messages and recent
  runs, including an optional executed model. Its declared fields do not
  establish the original launch key, effective provider restrictions or
  subscription binding. A title, copied first prompt or worker self-report
  cannot fill those gaps.

A previous read-only delegation from M5 Pro 1 to M5 Pro 2 returned one
Codex Astra 6.3 run in approval-required mode. The server reported the
originating environment and thread. The worker reported a read-only sandbox
and restricted network. That probe ran outside this journal.

## Disposable verification fixture

`new T3ArrivalVerifier()` refuses new pickups. With synthetic authorities
only, the fixture tests one explicit approval-required profile with a
read-only sandbox and restricted network. This profile is a test assumption.
The experiment does not establish how a live provider implements that mode.

Pass the verifier to `ArrivalJournal`. Include the caller, client request ID,
environment and absolute project root in the request's `binding`. Schema 2
pins them with the installation, session, project, initial message digest,
account and execution settings. The client request ID is unique per journal.
Use a fresh disposable file for this schema. The callback verifier remains
available for the original generic journal tests.

After a lost reply, `recover(operationId)` reads the saved request and
requires two independent Ed25519 signatures over synthetic JSON records.

1. A complete creation lookup by environment and client request ID must
   prove exactly one matching assignment, actual first prompt digest,
   thread and first run.
2. The runtime authority must confirm that same launch, effective model,
   provider instance, subscription, effort, mode and restrictions.

A direct `reconcile(receipt)` checks both records again and requires the
claimed thread and run to match. Failed reads and missing, ambiguous or
unverified evidence leave the attempt uncertain. An arrived operation
replays from disk even while the adapter is offline.

Run `node_modules/.bin/tsx --test v2/arrival/*.test.ts` from the repo root.
The tests use synthetic keys and temporary SQLite journals. No signing
service, T3 execution path or board route is implemented. W1a still needs
a trustworthy live lookup, independent enforcement and account evidence,
and the interrupted two-machine experiment in [LLP 0011](../../llp/0011-ledger-v2-implementation.plan.md).
Production execution also requires admission, atomic capacity reservation,
target-side subscription checks and the off-host recovery barrier.

## Two-machine follow-up on 2026-12-16

An independent read-only Codex delegation to M5 Pro 2 on T3 0.1.16
reported the requested approval-required mode, read-only sandbox and
restricted network. It could identify MCP creation and the provider
instance. The public record did not expose the client request ID,
independent enforcement evidence or a verified subscription. This was
a capability probe outside Ledger. Do not retry an uncertain launch
based on this result. The [interrupted pickup trial](../pickup-trial/README.md)
uses synthetic authorities only.

## D.3 capability recheck on 2026-12-19

A read-only review of T3 CLI 0.1.17 help and the available MCP schemas
still found no independent read mapping a lost client request ID to a
unique launch. With a known task ID, retain the environment, thread,
run, provider instance and executed model when available. Compare them
with the original assignment. A matching project path or configured
mode cannot establish the effective sandbox, network policy, subscription
or that a worker stopped. A thread's read-only flag concerns messaging.
Missing evidence leaves the handoff held. Do not launch again to look it up.

The [physical D.3 process trial](../ownership/README.md#d3-physical-process-test)
covers a fixed Node program only. Its supervisor cannot attest an agent
session. LLP 0012 keeps the evidence requirement independent of the harness.

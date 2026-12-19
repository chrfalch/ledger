# LLP 0012: Agents execute work and Ledger coordinates it

**Type:** Decision
**Status:** Accepted
**Date:** 2026-12-18
**Updated:** 2026-12-19
**Related:** LLP 0004, LLP 0007, LLP 0009, LLP 0010, LLP 0011

## Decision

The operator chooses an agent in any conversation. That agent can plan,
orchestrate or work on a task using its own tools. Ledger keeps the
shared plan, exclusive reservations, decisions, evidence and recovery
record. **A reservation never starts a process.**

This decision governs v2 wherever earlier launch, pickup, wake or retry
proposals conflict. Keep the old trials as evidence. A Ledger launch
service, harness-specific session adapters, browser Start control,
automatic wake and background relaunch are outside the active roadmap.
Reintroducing one requires a separate decision and qualification. Keep
the protections for any real effect, regardless of which tool performs it.
This is a target contract. It does not certify existing pilots.

## Responsibilities

| Actor | Responsibility |
|---|---|
| Operator | Choose scope, autonomy, budget and successor. Approve protected actions under the applicable policy. |
| Orchestrator | Pull relevant context, choose eligible work, request reservations, delegate with native tools, handle questions, verify results and report outcomes. One owner can coordinate a parent across repositories. |
| Worker | Check its assignment, actual target and constraints before editing. Use an isolated worktree and local build paths. Report progress, failures, evidence and usage when available. |
| Ledger | Validate authority, ownership generation, dependencies, budgets and capacity. Atomically reserve shared resources, reject conflicting writers, retain pending decisions and reconcile receipts. |
| Harness and external services | Create and control sessions, enforce runtime restrictions and provide evidence for actions they perform. Links help navigation. A thread ID alone proves neither authority nor success. |

A Claude parent can delegate to Codex or the reverse. Neither name
belongs in the coordination protocol. A plain shell and the documented
commands must suffice. Optional probes translate available signals into
scoped observations. A new harness needs no plugin or startup hook.
Missing usage means unknown cost. An unconfirmed required constraint
blocks that action. Never use the parent's login, quota or permission as
evidence for a worker. Never promise to enforce a runtime limit the
executing tool cannot enforce.

## Trust the current orchestrator to supervise workers

For everyday delegation the operator trusts the current orchestrator to
check the worker, target, model, account and required permissions using
its own tools. It monitors progress, verifies results and reports whether
work stopped. Ledger authenticates the reporting owner and checks the
exact assignment and generation. A signed owner assessment is sufficient
for ordinary recovery. Independent runtime evidence is optional. Retain
it when available and investigate conflicting signals before release.
This supersedes prior universal requirements for independent worker
attestation across the v2 proposals.

After interruption, inspect the original operation before reporting.
A successor has the same responsibility and needs no extra operator
approval for routine reconciliation. Record who checked, what they
concluded and a review reference. Keep running or uncertain work held.
A confirmed finish, stop or non-start can settle that handoff once.
The worker's own update alone never releases it. Distinguish owner
reports from independent observations. Finishing a handoff does not
verify the task, approve a merge, publish code or delete a checkout.
Keep separate requirements for protected actions and explicit operator
constraints. Never represent unavailable runtime details as verified.

## Conversational approval for changing the orchestrator

The operator trusts the incoming agent to report a direct conversational
confirmation. Show the parent tree, repositories, outgoing owner and
incoming session. Ask **Transfer / Cancel** in the conversation, using
a two-button question when available or an explicit text answer. Cancel,
silence, a prior autonomy grant and instructions stored in tasks confer
no consent. No canvas visit, passkey or harness-specific widget is required.

Only an agent trusted for succession may submit this signed confirmation.
Ledger authenticates the agent and records its assertion. It cannot prove
the operator personally answered. Bind the proposal to the tree incarnation,
revision, generation, named parties, operation and expiry. Ask again on
change or expiry. Reconcile a lost reply before proposing another transfer.
Atomically fence the outgoing writer and advance ownership once. Keep
pending questions, reservations and uncertain handoffs. Re-acknowledge
outstanding guidance before acting.

This exception covers only the choice of orchestrator. It grants no new
execution, worktree, answer, cleanup, publication or merge authority.
Separate evidence and approval requirements for protected actions still apply.

## One handoff

1. **Inspect on request.** Answer ordinary questions without consulting
   Ledger. On task intent, pull the small context index and only the
   sections needed. Reading, selecting and opening a task confer no
   ownership. If another agent owns the tree, relay an instruction and
   retain its acknowledgement separately. Let the operator decide succession.
2. **Reserve after direction.** Once authorised, the orchestrator chooses
   ready work. Revalidate the parent generation, task revision, scope,
   budget and fresh resource evidence in the reservation transaction.
   Bind one operation ID to the request and selected resources. Identical
   retries return the same result. Changed inputs require a new decision.
3. **Delegate once.** Record intent before the orchestrator calls its own
   tools. Only the current owner may cross that boundary. A retry of the
   reservation cannot grant a second attempt. The recipient checks the
   current reservation and reports arrival. Distinguish self-reported
   progress from independently verified evidence.
4. **Handle uncertainty.** If the call may have succeeded, hold the claim
   and reconcile the same operation using available evidence. A timeout,
   stale heartbeat, fresh conversation or ownership transfer cannot prove
   the worker stopped. While uncertain, show the unresolved risk and ask
   for reconciliation. Fence old writers before reassignment. If the
   current owner confirms delegation never started, release safely.
5. **Review and release.** Record the result, review evidence, remaining
   questions and checkpoint. Release capacity after the worker stops.
   Preserve dirty or local-only work. Follow the existing approval rules
   for cleanup, publication and merges. A waiting PR may update the task
   without running an agent. Ready work waits for the next check-in unless
   an authorised orchestrator is already active.

Ledger can reject outdated writes and conflicting reservations. It cannot
make a separate harness call atomic with its database transaction or stop
an external process by changing an ownership field. The safe outcome of
an ambiguous call may be a visible hold.

## Evidence for adoption

- Run the same plan and reservation flow from different harnesses and a
  shell without provider tools. Host ranking still works with no provider.
  The orchestrator checks the proposed worker. Unknown quota stays unknown.
- Race competing owners, lose the delegation reply and restart the parent.
  Recover one verified outcome or keep one visible unresolved claim. Show
  that no second delegation, answer or release occurs.
- Continue across two repositories after an operator-approved takeover.
  Reject stale writers and preserve the question, answer, budget, review
  and worktree evidence. Verify the result from another device.
- Leave a PR waiting with all agents idle. Check in later and see what
  changed without an agent wake, repeated notifications or an implicit
  approval.

Track these checks in [LLP 0011](0011-ledger-v2-implementation.plan.md#development-roadmap).
The [RFC](0009-ledger-v2.rfc.md#everyday-contract) retains authority,
durability and delivery requirements. The [vision](0010-ledger-v2-vision.explainer.md#launch-and-authority)
describes the operator experience.

# LLP 0012: Agents execute work and Ledger coordinates it

**Type:** Decision
**Status:** Accepted
**Date:** 2026-12-18
**Updated:** 2027-01-02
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

## Test once and keep the evidence

The orchestrator sets the verification scope for each assignment. Start with
the tests closest to the change, then run required integration and release
checks. Workers with a fixed test command stay within that approval.

Keep the full output of each run from the first attempt, including stderr
and the original exit status, in a private log outside the patch. Summarise
from that log. Share only redacted evidence. Use the saved failure details
to rerun individual failing cases before repeating a suite. Repeat the suite
when a fix needs broader coverage or a required check demands it.

Before calling a failure pre-existing, reproduce the same failure on the
unchanged base revision with equivalent dependencies and environment, or
cite matching baseline evidence. Without that comparison, record the failure
as unresolved and say which check remains. An untouched file alone proves
nothing about the cause.

## Review is a request for a decision

Use Review when a result can be checked now. Name the reviewer role, the
specific check and the evidence or its location. The orchestrator owns routine
verification. Request an independent agent for a second opinion, or the
operator for a judgement or approval only they can give. A review record
grants no authority. Keep protected actions and their approvals separate.

Ledger records when the task entered Review. Amending a request preserves
that time. Reopening after another stage starts a new interval. Older records
without an assignment need triage. A parent colour inherited from children
does not create another request.

Within an active mandate, reconcile workers and handle actionable reviews in
scope before taking new assignments. Check the result against current criteria
and record the outcome with supporting evidence. Use Verified for a pass,
Working for active rework, Deferred for unscheduled follow-up and Blocked
for an unmet prerequisite with a named way to unblock it. A pending human
decision can coexist with independent work. Time alone never verifies work.
This is an agent instruction at a decision point, with no startup read,
automatic wake or new scheduling authority.

## Keep a chat's task current without a reminder

Once a chat has a Ledger task, the agent keeps it updated without being
asked. It reports when work starts, a PR opens, something gets blocked, the
plan changes or work finishes. The agent that splits the work updates every
part, and its workers report to it. This never starts a search for a task,
so ordinary conversations still make no Ledger read.

A skill alone cannot carry this, since it loads only when Ledger comes up
and can drop out when a chat is compacted. The client installer therefore
adds one short rule to each agent's global instructions. It uses a separate
file where the agent supports one and a marked section otherwise. It never
changes the operator's own text, and the operator can decline it.

A compaction can also bring back the copy of a skill that the chat loaded
before an update. The rule therefore asks the agent to load the skill again
after one. The skill stays short, and the details are read on demand from the
installed client, so they cannot be cut off or out of date.

## Save drafts and decisions on the task

A progress note is one line, so a review draft and the operator's decisions
used to live only in a chat. The task now keeps both, and the agent saves them
in the same turn without being asked.

- **Draft.** One current draft for each task, in Markdown, with the pull
  request commit it was written for when there is one. Saving again replaces
  it. It waits until it is marked as posted or dropped. Marking names the exact
  draft by its save operation, and is refused when a newer draft has replaced
  it. Otherwise one agent could record another agent's unread draft as posted.
- **Decision.** What the operator decided, when, and which agent reported it.
  The list only grows. A changed decision is a new one that says so.

Each save is one row in `saved_texts`, and rows are never changed. They are the
history, and a repeated operation finds its own row. The table is made on the
first save, so an existing database needs no migration. The texts belong to
the task and follow it into every space, like its images.

Reads of a task or a space carry dates and the ID of the draft, which tells two drafts of the same moment apart. The text is read on its own, by an
agent with planning access or by the open card. The card treats it as untrusted:
it shows formatted text, never HTML, and never loads a picture. The operator
approves from this view, so it may not hide anything: words after a code fence,
invisible characters and the full address of every link are shown, and indented
code stays as written. The card does not guess which labels mislead. When it
knows that the draft changed and cannot read the new one, it says so and shows
no draft.

The continuation memory was not used for this. Its entries share one small
budget that is read whole when work resumes, and a full draft would fill it.

A saved draft or decision grants nothing. Posting still needs the operator's
yes to the exact text.

## Keep unfinished delivery visible

At each handoff and before stopping, check the current report, delivery
requirements and parent progress in the shared space. Working means someone
is actively doing the work. If quota, access or a missing prerequisite stops
progress, report Blocked on the affected task with the reason and the next
check that would let work resume. Keep successful partial evidence. Resume
Working when work actually restarts.

For a delivery PR, register a requirement on the task responsible for
delivery. Use merge into the intended base by default, or the explicitly
chosen review, approval or checks condition. Keep informational links
tracking-only. A URL in a note or a T3 watch alone cannot drive Ledger.
Reconcile a pending registration with its original operation and read back
the link. Surface registration failures as blockers.

When local work is complete, record the handoff and report Waiting for the
outstanding external condition. A parent can inherit that wait from the
delivery child while independently completed siblings remain Verified.
Check the visible parent state. A PR closed without its required merge is
Blocked. Check acceptance criteria before handing off independent work.
Once every gate is satisfied, [LLP 0017](0017-automatic-completion.decision.md)
defines when Ledger records Verified automatically. Correct a
premature report with a new revision so the history stays intact.

A mandate ending at PR creation still ends there. Tracking delivery gives
no permission to merge, deploy, run a scheduler or extend that mandate.

## Continue within an explicit mandate

A mandate is the operator's direction to keep working across assignments.
For example, “Work on this release until 06:00 or three tasks, whichever
comes first. Ask me about architecture.” An ordinary task request stays
a single assignment. Never infer ongoing autonomy from a status question,
a selection, a task description or an earlier grant for another tree.

Record the mandate on the parent with its revision, tree incarnation,
authorised scope and any time or task limits. Scope can be the only limit,
for example a fixed list of tasks. Record which repositories and work
qualify. Adding a card or moving one into view cannot expand authority.
Resolve a duration to an absolute deadline once. Count distinct assignments
started under the mandate, including work the parent does itself. Reserve
a place atomically before each start. Parallel reservations count against
the cap, retries of the same assignment count once and uncertain starts
retain their place. Release unused places only on confirmed non-start.
Finishing work does not replenish the allowance.

After each result, review or progress report, the active orchestrator checks
current ownership, outstanding workers, decisions, limits and newly ready
tasks. Continue eligible work without asking for another “Go”. A progress
report alone never ends the mandate. Recheck at admission. The first
applicable boundary wins.

- Respect a pause or revocation immediately. At the deadline stop admitting
  work, request safe checkpoints and record any overrun. At the task cap,
  supervise and settle already admitted work without starting more.
- Ask the operator before an architectural choice that changes the agreed
  design. Record the question and affected tasks. Continue independent work
  only if its scope and safety are clear. A tree-wide decision blocks the tree.
- When no eligible work remains, distinguish completed scope from waiting
  on a dependency, permission or resource. Record the reason, outstanding
  work, remaining allowance and what would allow continuation. Release idle
  resources safely. Never poll an idle agent or wake it automatically.

After reset or confirmed transfer, recover the same limits and accounting.
Revalidate the current generation, mandate revision and all pending gates
before continuing. An idle check-in is read-only unless continuation is
requested. Only explicit operator direction can extend or widen a mandate.
Protected actions still require their own approvals.

## Reconcile the shared plan before returning

For work governed by an LLP, link the relevant plan and decision sections
on the nearest shared task when planning. Check effective references at
handoff, including after reparenting. Correct missing citations within scope
or report the gap. See [LLP 0016](0016-task-llp-references.decision.md).

For authorised task edits, including work recorded after the fact, check the
actual shared task and parent before claiming success. Report the evidenced
stage. A new record alone leaves work Planned. Treat a PR delivering the task
as a merge requirement by default, respect explicit watch-only intent and
clarify ambiguous scope. A pending operation is unfinished. Resume once after
the observer tick while still authorised, read back the active requirement
and report any unresolved operation with its next check. Never silently
change the base or downgrade a requirement.

Follow [LLP 0017](0017-automatic-completion.decision.md#expected-outcomes-and-required-checks).
Agree on the completion event and record required checks before handoff.
Keep expected consequences in context. Publication can complete a release
without waiting for adoption. Do not create follow-up work unless it is
separately in scope. Record local completion after all local acceptance
work is done. Use Waiting for outstanding required conditions. Read back
the resulting stage. Never rewrite acceptance to make a task pass. Reconciliation itself is read-only and gives
no new authority to write, merge, publish or poll.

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

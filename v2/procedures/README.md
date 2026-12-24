# Repeatable task trees · C.12

Use a task tree as the source for a repeatable procedure. The source stays
ordinary work. Saving captures a reviewed definition for later use. Each
run gets a fresh root, descendants, checklist state and internal dependencies
in the selected space. Run history and the saved version survive subsequent
edits. See [LLP 0020](../../llp/0020-repeatable-tasks.decision.md).

On the board, a source with no recorded work is labelled **Template** and
starts folded. It has its own entry in the state filter. **Workflow and
runs** in a source task's details opens the saved workflow with its history.

Each run is one row on the task it belongs to. A PR review is listed on its
tracking card, any other run on the workflow's source card. The row shows the
machine or reviewed head, the start time, state and progress. Open it to see
the steps, approvals and links in the side panel. **Needs you** marks a run
that waits for your approval or decision. Finished runs with a newer run for
the same machine or PR move under **older runs**. A run stays an ordinary
card when the task it belongs to is not in the space.

## Find the right version

Open **More options → Workflows** and choose a definition. Arrows point
from prerequisites to dependent steps. Select any card to inspect its
instructions, conditions and approval requirements. **History** shows
previous versions and links to actual runs. **Run setup** takes you to
the input fields. Previewing the graph does not start work.

A conditional step shows who decides, where Yes and No lead, and where
the paths meet again. Select the diagram and open **Try a decision** to
explore outcomes locally. A declined approval pauses work. An explicit
skip bypasses the step, leaving other prerequisites in force.

In a run, open the task’s **Decision path** to see the recorded outcome.
Pending decisions expand automatically once prerequisites are met.
Use the separate decision controls to preview and confirm an actual change.

To discover definitions from the command line, run the
following from an all-spaces installation. Use the trusted planner on the
host instead of `ledger-v2` if appropriate.

```sh
ledger-v2 schema workflow
ledger-v2 --space ledger workflow catalog
ledger-v2 --space ledger workflow runs ID --pr 55849 --open --limit 20
ledger-v2 --space ledger workflow run RUN_ID
ledger-v2 --space ledger workflow versions ID
ledger-v2 --space ledger workflow insights ID
```

For Disk cleanup use `workflow runs ID --machine "MBP M4 Max" --open`.
When machine is the only input, a confirmed start resumes the matching
unfinished run in the same space for that operator and workflow. Names
ignore ASCII case and trailing spaces. Use the same name across sessions.
Recheck the physical target and candidates. After completion, a new run
has fresh decisions. Omit `--open` to include completed runs, then read
`workflow run RUN_ID` for the latest root report with any recorded totals.

`workflow runs` returns bounded indexed run summaries newest first (default 20,
cap 100) without parsing full plan bodies. Omit `ID` to search across workflows
in the space. Filter with `--open`, `--pr REF` or `--issue REF` (number,
`#number`, `owner/repo#number` or exact GitHub URL), and page with `--cursor`
and `--limit`. Restart from page one if membership changes. Load one full run
on demand with `workflow run RUN_ID`. Its `nextSteps` are the steps that can
move now, with `waiting` where a decision or approval is outstanding.

To show the operator a workflow, send its canvas address. `workflow catalog`
returns it as `url`, `workflow runs` as `workflowUrl` and an on-call round as
`plan.url`. The form is `#SPACE?workflow=ID`. It opens the current definition,
including inherited and retired ones, and approves nothing. The host CLI needs
`LEDGER_V2_CANVAS_URL` for a full address.

Resolve names by origin and ID. A space can discover its operator's
workflows in ancestor spaces. Inheritance gives no execution privileges.
To resume, take the local run's `taskId` and inspect `plan-tree TASK_ID`
(`tree TASK_ID` on the host). Check `reconcile TASK_ID` and outstanding
steps. Do not create another run just to continue a previous one.

## Improve a saved definition

Use **Edit workflow** or `workflow revise` in the space that owns the
definition. A source task and a new run are both optional. A saved
revision increments the version and preserves previous runs, including
their original instructions. SDK reviewer bindings and pinned inclusions
stay intact.

Inspect `workflow versions ID` for versions and pending proposals, and
`workflow insights ID` (with optional `--evidence KEY`, `--cursor CURSOR`,
`--limit N`) for recurring patterns.
Explicit feedback can justify a draft immediately. Otherwise look for
recurrence in at least two distinct runs of this version. Avoid unsolicited
prompts and duplicate proposals. Check the context before changing a step.
A repeated skip can mean the condition worked exactly as intended.
Dismissal hides the current patterns for the steps changed by that draft.
New evidence can bring a pattern back. Matching edits are compared exactly.
The summary shows which runs to inspect without quoting their contents.

In the canvas, **Edit workflow** opens a draft of the next version. All steps
are on the page. Text is edited where it is read, and the rules of a step are
the same sentences as in a task. Edits are kept in that browser until you
choose **Save draft**, which keeps them in Ledger, or **Preview changes** and
then **Publish version**. Runs use the published version until then. If someone
else saved a draft or a version meanwhile, both are shown and you choose.
Steps from an included workflow can be read there, but not changed.

For example, given a one-step machine workflow at version 2 with key
`measure` and no pending draft, preview a clearer instruction like this.

```sh
edit='{"version":2,"plan":{"key":"measure","title":"Measure free space on {{machine}} before and after cleanup"},"rationale":"Make the comparison explicit","evidence":["Operator requested both measurements"]}'
ledger-v2 --space ledger workflow revise ID "$edit"
```

Supply the **complete** edited plan from the unbound definition. Keep its
keys and placeholders. Never substitute a partial tree or paste a bound
run. The signed request including escaped JSON must fit 16 KiB. Review
the changed steps, rationale and evidence before confirming publication.

To save a private draft for later, use `workflow propose ID "$edit"`.
This writes one proposal without publishing a version. To replace or
publish it, read `workflow versions ID` and include the current proposal’s
`digest` as `expected` in the revision JSON. Preview with `workflow revise`.
Only the resulting **preview digest** can confirm publication. To discard a
draft on request, use `workflow dismiss ID VERSION DRAFT_DIGEST`. Propose
and dismiss take effect immediately. Neither accepts `--confirm`.

## Preview each change

The examples below are separate previews. Replace example names and IDs
with actual values. Show the intended space, version, rendered plan,
inputs and differences to the operator. After explicit approval of a
single preview, repeat exactly that command with `--confirm DIGEST`
using its digest. If stale, get another preview and a new answer. On
a lost reply check history before retrying. Never reuse consent.

```sh
ledger-v2 --space ledger workflow save TASK_ID '{"fields":["machine"]}'
ledger-v2 --space ledger workflow start ID '{"machine":"MBP M4 Max"}'
```

For Disk cleanup, inspect all nine steps, the exclusion list, operator
checkpoints and the measurements before and after cleanup. Verify the
actual machine. A saved name cannot verify the machine where work runs.
Discard previous deletion lists and approvals. Check the current targets
with the operator before making destructive changes. The preview and the
confirmed start never delete files or launch agents.

Inputs use declared fields from `machine`, `repo`, `pr`, `head`, `package`,
`version` and `branch`. Use tokens such as `{{machine}}` in task titles,
descriptions and checklist text. Inputs appear in the root context. Pass
`{}` to start a workflow without inputs. Treat text and bindings as data.
Never include credentials, private conversations or standing permissions.

- Save with `{"includes":["OTHER_ID"]}` to compose definitions. Inspect
  the pinned versions and expanded tasks. Cycles and oversized expansions
  are refused. Resolve external prerequisites before making a subtree
  repeatable. Recheck live delivery links for every run.
- Use `workflow copy ID` to make a local copy before customising an
  inherited workflow. To update from an ordinary source tree, edit it
  and preview `workflow save TASK_ID '{"id":"ID"}'`. Include any
  required fields and inclusions. Check the diff against the current
  version, especially run-specific data. Never silently learn from a run.
- Use `workflow retire ID` to withdraw a definition. Preserve completed
  runs and review evidence.

## Conditional steps

Set a rule on the source task before saving the workflow. The rule is
copied into new runs. Decisions, evidence and approvals stay in the run
where they were recorded. Removing a source rule uses `set-step` with
`step: null`. For schema details, use `ledger-v2 schema apply set-step`.

For example, a cleanup run may include a child that applies only when
there are inactive worktrees. An agent can decide whether candidates
exist. The operator separately reviews the exact list before deletion.

```json
{
  "title": "Prune inactive worktrees",
  "step": {
    "when": "There are inactive worktrees eligible for removal",
    "decider": "agent",
    "approvalRequired": true
  }
}
```

On the run task, read `stepState.revision` from `reconcile`. An agent
assigned to evaluate this condition can preview a decision using current
evidence. For example, after inspecting the target and finding no candidates,
with revision 0, use

```sh
ledger-v2 --space ledger workflow decide TASK_ID 0 skip "No eligible worktrees found"
```

Check the preview and repeat it with `--confirm DIGEST` only within the
agent's decision mandate. Reconcile again after the write. A stale preview
requires a fresh evaluation. An explicit skip satisfies prerequisites
without claiming work was done. If candidates exist, use `apply`. The
step then waits for operator approval in the canvas. Declining leaves it
waiting. Approval alone grants no permission to delete anything.

- For human judgement use `decider: "operator"` with `when`. For an
  unconditional approval checkpoint use only `approvalRequired: true`.
- For Ledger use `decider: "ledger"`, a literal `when` and one named
  signal from `pr-approved`, `pr-merged`, or `npm-published`. Check the
  linked evidence on the run task. Missing or stale evidence cannot
  justify skipping. A PR closed without satisfying its condition can be
  skipped automatically at the next host check. A recorded skip is final
  for this run. Conditions never run commands or expand inputs.

**Approvals from chat (LLP 0020 C.18).** Before acting on a gated step,
resolve applicability, check prerequisites and reconcile. For exact targets,
preview `workflow request-approval TASK_ID REVISION REQUEST_JSON` using
`stepState.revision`. Supply a summary and the full list, for example
`{"summary":"Prune finished worktree, keep branch","targets":["/repo/worktree-a · clean · head abc1234"]}`.
Use literal, unambiguous names. Never include secrets or shorten a list to
fit. Within the planning mandate confirm the same request with
`--confirm DIGEST`. This requests review only. Send the resulting
`approvalLink` in chat with a concise summary and pause. Do not ask for
a duplicate widget decision or use browser automation to approve. Agents
can answer T3 questions. Chat replies cannot satisfy operator gates.

On return, reconcile the original task. Require ready, approved and the
same request ID, run, machine, action and full list. Check the actual host,
exclusions and current candidates again. Stop on drift. Replace a changed
list with a new request and wait for fresh approval. Respect declines.
Execute only within an existing mandate. If work already happened, report
the discrepancy, never repeat the action or misstate when approval occurred.

## PR reviews

A reviewer is an ordinary workflow with a repository binding. Find it
using `workflow catalog`. Use `workflow runs ID --pr 55849` (or `--issue REF`,
`--open`) for indexed attempts, `workflow run RUN_ID` for one full run, and
`workflow versions ID` for versions and drafts. Direct `workflow start` previews
detect an open matching attempt and return `resume` so confirmation resumes the
existing run without creating duplicate work. Older clients that cannot handle
resume previews receive an actionable refusal naming the existing run ID.
If a registered repository has no SDK reviewer, preview a new binding
from an ordinary task tree in the intended space.

```sh
ledger-v2 --space sdk-on-call workflow save TASK_ID '{"reviewerRepo":"expo/expo","fields":["repo","pr","head"]}'
```

Choose steps, dependencies and acceptance criteria in the tree. Keep
guidance separate. A previous fixed-step store is an offline archive.
The app does not read it or create a replacement.

In a [shared round](../rounds/README.md), show the PR and disclose tree
creation when offering Workflow or Skip. Resume an existing
`current.runTaskId`. Verify the PR head before proceeding. A run grants
no permission to request a bot, trigger CI, post comments, approve, mark
seen or merge. Each protected action requires its own approval.

## Host and recovery

The host supplies the operator from its authorised Serve login. A signed
planner needs an active all-spaces grant. The digest binds a preview to
the proposed change. It cannot prove that a person clicked a particular
button. The client must faithfully convey the operator's answer.

For a trusted host shell, set `LEDGER_V2_WORKFLOW_OPERATOR` in the private
plan wrapper to the lowercase hex SHA-256 of the exact Serve login (UTF-8,
no trailing newline). This joins the host CLI to the same namespace. This
setting is local to the host, where the user already owns the database.
Never use the local fixture default as evidence of a production match.
Keep the SQLite file and signing material private. Roll back the server
and client bundle together and preserve the separate workflow database.

Run disposable tests with `node --import tsx --test v2/procedures/*.test.ts`.

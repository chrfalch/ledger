# Conversational procedures (C.3)

This trusted local CLI records manually proposed review plans. The operator,
repository, role and context must match. The caller supplies those identifiers
and verifies the operator's answer. Run only on request. Use a dedicated
private path and a lowercase 40-character Git head from the current PR.

## Disposable walkthrough

From the repository root, in Bash or Zsh, start a private store.

```sh
db="$(mktemp -d)/procedures.sqlite"
procedure() { node --import tsx v2/procedures/cli.ts "$db" "$@"; }
procedure init
expo_review() { procedure "$1" alice expo/expo reviewer colleague "${@:2}"; }
expo_review propose expo-bot wait-review
```

Show the operator the scope, version, target if present, effect, ordered
preview and notice. Offer **OK** and **Cancel**. On an explicit choice, pass
the returned ticket and that answer verbatim. Never infer consent from a
previous answer. These commands illustrate separate conversation turns.

```sh
expo_review decide TICKET OK
expo_review history
expo_review suggest expo/expo#42 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
expo_review decide NEW_TICKET Cancel
expo_review rollback 0
procedure propose alice expo/expo reviewer sdk-duty triage approvals
procedure propose alice facebook/react-native codeowner internal rereview reply approvals
```

Each proposal contains one to six distinct step names from
`expo-bot`, `wait-review`, `check-backport`, `triage`, `review`, `rereview`, `approvals`, `reply`.
Use opaque identifiers and step names only. Never pass conversations or secrets.

* OK on a proposal saves a new version. Rollback also requires OK and appends
  a new version copying the requested earlier steps. Version zero disables suggestions.
* OK on a suggestion records a plan pinned to that PR, head and procedure
  version. Each request gets a fresh ticket. Repeating a decision returns its
  original receipt. A stale pending OK fails after any version change.
* Cancel records a refusal without changing the active version. The private
  store retains suggestions and decisions. There is no automatic learning.
* No choice grants authority. The CLI cannot inspect GitHub or revalidate a
  head. Recheck the live target before using a plan. A new head requires a
  new suggestion. Posting exact content, requesting a reviewer, approving
  and merging remain separate protected actions outside this tool.

Run tests with `node --import tsx --test v2/procedures/cli.test.ts`.

## Shared host procedures (C.7)

The host integration calls `workflow(file, operator, repositories, input)` in
[shared.ts](shared.ts) with an authenticated operator and the current space's
registered repositories. The server supplies a dedicated private SQLite path.
The local C.3 walkthrough above uses a separate store. A device key or a
space membership alone cannot establish the operator.

Send `{ "action": "list" }` only for explicit library inspection. All other
actions require one exact `repo`, `role` and `context`. Ask for clarification if
a role or context is ambiguous. Never load procedures on startup. For example,
to propose checking SDK backports before recommending closure, send

```json
{"action":"propose","repo":"expo/expo","role":"reviewer","context":"sdk-duty","steps":["triage","check-backport"]}
```

Show the reason in the conversation, then compare `current.steps` with
`offer.plan.steps` in order. Show the scope, effect and preview when asking
for confirmation. Do not persist arbitrary text, transcripts or GitHub content.
The host returns a signed ticket carrying the proposed steps. It is readable
by its holder, so keep it private and discard it after the decision. No draft
row is saved. Dismissal leaves the workflow untouched.

* Send `decide` with the same scope, exact ticket and explicit `answer` of
  `OK` or `Cancel`. Decision receipts store only a digest and the answer.
  Replays return a historical receipt and grant no new use. A concurrent edit
  invalidates an outstanding OK.
* For `suggest`, supply a PR `ref` and current 40-character lowercase Git
  `head`. A missing or disabled workflow returns `suggestion: null`. Recheck
  both values and include them again on OK. The engine compares what the
  caller supplies and does not fetch GitHub. A changed target needs a fresh
  suggestion. Protected actions require their own approval.
* `history` includes earlier versions. `rollback` takes an earlier numeric
  `version` or zero to disable. A confirmed restore appends a new version.

Run both suites from the repository root with
`node --import tsx --test v2/procedures/*.test.ts`.

### Trusted host and clients

The HTTPS route uses the verified Tailscale Serve login for the operator
namespace. A signed installation also needs its current all-spaces grant.
Open **More options → Preferences & workflows → Workflows** to inspect,
create, reorder, disable or restore a procedure. Preview the ordered steps
and confirm the repository, role and context before saving. A signed planner can teach and request a plan.
Clients cannot set the operator in a request. Each local fixture uses its
own database and the test operator `operator`.

For a trusted host shell, set `LEDGER_V2_WORKFLOW_OPERATOR` in the private
plan wrapper to the lowercase hex SHA-256 of the exact Serve login (UTF-8,
no trailing newline). This joins the host CLI to the same namespace. This
setting is local to the host, where the user already owns the database.
Never use the local fixture default as evidence of a production match.
Keep the SQLite file and signing material private. Roll back the server
and client bundle together and preserve the separate workflow database.

The signed ticket proves which preview was shown to the calling client.
Like other conversational decisions, it relies on the caller to convey
the operator's actual answer. It cannot prove that a human clicked a
particular button. The ticket grants no authority to act on GitHub.

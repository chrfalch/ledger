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
`expo-bot`, `wait-review`, `triage`, `review`, `rereview`, `approvals`, `reply`.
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

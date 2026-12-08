# Working on this repo as a team

## Taking it

Two ways, and they suit different people.

**Fork it** if you expect to diverge: a different model plan, no Codex, your own
agents. You get your own history and you pull fixes when you want them.

**Clone it** if you expect to stay close and send changes back. Keep your local
differences on a branch, and rebase that branch when `main` moves.

Either way, run `bin/deploy --dry-run` before your first deploy.

## What to change locally, and what to send back

Change locally, and do not send back:

- The `model:` line in any agent, if your plan differs.
- Rules that name a tool you do not have. Prefer a deploy flag: `--no-codex`,
  `--no-argent`, `--no-antigravity`, `--no-stacks`, `--models`.
- Anything specific to your employer, your repos, or your own habits.
- Agents that are yours alone. Put those in `~/.claude/agents/`, where deploy
  leaves them alone, not in `agents/` here.

Send back:

- Bugs in `tools/deploy.ts` or `tools/apply-policy.ts`, with a test that fails
  before the fix.
- Rules that are true for everyone, not just for your project.
- A missing gate: a rule that names a tool or model but carries no `needs:`.
- Corrections to the README or to anything under `docs/`.

## Never commit

This repo holds no secrets and no personal state, and must stay that way. None
of the following belongs here, in any file:

- API keys, tokens, or anything read from an environment variable.
- The contents of `~/.claude.json`: trusted project directories, your MCP
  servers, your plugins and marketplaces, your account identifiers.
- Your own `permissions.allow` entries.
- Absolute paths that contain your username.
- Repository names or ticket numbers from work that is not public.

Deploy is built so none of this ever needs to be stored. It merges a few keys
into the live files and prints everything it left alone.

## Before you open a pull request

```sh
npm test
npm run typecheck
node --check bin/deploy
```

The tests write only to a temporary directory.

A change to what deploy writes needs a test that proves the change, and proves
that an existing config survives it. The merge is the dangerous part: a teammate
may have hooks, permissions and a model choice that this repo knows nothing
about, and none of it may be lost.

## Writing

Every rule file is read by an agent on every turn, so every line costs tokens on
every turn. Add a rule only if it changes behaviour. Delete a rule that has
stopped being true. Say what to do, not why, and put the why in an LLP document
in `llp/` (see [Design documents](#design-documents)).

Keep a rule to the trigger and the decision. Detail the agent needs only at that
moment goes in a note, `notes/<name>.md`, and the rule says when to read it:
"Before you open a stacked PR, read `~/.claude/notes/stacked-prs.md`." Deploy
renders the notes through the same gates as the rules and copies them to
`~/.claude/notes/`.

Anything that names a model or a tool needs a gate, so a teammate without it does
not read about it. Gates work the same in rules and notes. Whole file:

```markdown
---
needs: argent
---
```

A block inside a file:

```markdown
<!-- needs: gpt-6.2-astra -->
- Astra wrappers never run below high.
<!-- /needs -->
```

`npx tsx tools/build-rules.ts --vocabulary` lists the names a gate may use.

Figures measured from one person's sessions should say so.

To check that a change to the rules still changes behaviour, run
`npm run eval:rules`. It runs each case in `evals/rules/` as a real Claude Code
session in a temporary home, once with the current `rules/` and `notes/` and once
with a candidate copy in `.claude/evidence/candidate/`, then prints the pass rate
of each and the list-price cost. It signs in with your Claude login and spends
real money, so `npm test` does not run it; `tests/eval-rules.test.ts` covers the
graders and the harness offline. `--case`, `--rules` and `--runs` narrow or
repeat a run.

## Design documents

New design goes in `llp/`, as a numbered design document such as
`llp/0000-ledger-architecture.explainer.md`. `DECISIONS.md` stays as the history
of past decisions; do not add new ones there. Run `npm run llp` to check the
document headers, links and `@ref LLP` comments; `npm test` runs the same check.

A change to how the system works updates
`llp/0000-ledger-architecture.explainer.md` in the same PR. The reviewer checks
this. `npm run llp` warns, without failing, when a branch changes a file with an
`@ref` comment that names LLP 0000 but does not change LLP 0000.

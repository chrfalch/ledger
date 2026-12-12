# LLP 0006: One model registry

**Type:** Decision
**Status:** Draft
**Systems:** ledger CLI, deploy, build-rules, agents, rules, notes
**Author:** Christian Falch / Claude
**Date:** 2026-12-11
**Related:** LLP 0000, LLP 0001 (D77)

## Summary

The operator changes the models Ledger uses often. Each change is done by
hand, and it touches many files. Before this LLP, the model list had six
copies in code:

- `tools/build-rules.ts`: the needs vocabulary and what each model requires.
- `tools/deploy.ts`: the default `--models` list.
- `tools/wizard.ts`: the same list, read from deploy.
- `tools/ledger/cost.ts`: the price table of D77.
- `tools/ledger/settings.ts`: the default `dispatch.model`.
- `tools/eval-rules.ts`: the model that judges rule evals.

Agents, rules and notes name the models again, as text. Two name forms are
used, and nothing maps one to the other:

- The API id, such as `claude-opus-5-5`. Agent frontmatter, prices and
  settings use it.
- The short name, such as `opus-5.5` or `gpt-6.2-sol`. Needs tags, prose,
  Codex `-m` flags and `deploy --models` use it.

A refresh can easily go partly wrong. For example, a price stays stale, or
an agent still names an old model.

This LLP makes one registry, `tools/models.json`, the source of truth:

- Code reads the registry. So code cannot drift.
- The markdown that is deployed as text (agents, rules, notes) names
  models. `ledger models check` finds drift in it, and
  `ledger models update` rewrites it.

## The registry

`tools/models.json` holds three parts.

**`models`**: one entry for each model, current or retired.

| field        | meaning                                                                |
|--------------|------------------------------------------------------------------------|
| `name`       | The short name, such as `opus-5.5`. It is the key. Needs tags and `deploy --models` use it. |
| `id`         | The id the provider takes: the Claude API id, or the Codex or T3 engine name. |
| `provider`   | `anthropic`, `openai` or `google`.                                     |
| `status`     | `current` or `retired`.                                                |
| `replacedBy` | Optional, for a retired model only: the name of the model that takes its place. |
| `price`      | Optional. USD per million tokens: `input`, `output`, `cacheRead`, and optionally `longPrompt` (`over`, `factor`). |
| `requires`   | Optional. The tools the model needs, such as `codex` or `t3`.          |
| `rank`       | Optional. `cost`, `intelligence`, `taste` (a number, or none), `note`, and `needs` (extra tags on its table row). |

**`agents`**: the lanes. Each entry names an agent in `agents/` and gives:

- `model`: the model name in the agent's frontmatter.
- `effort`: its frontmatter effort, or none when the file has no `effort:`
  line.
- `engines`: for a Codex wrapper, the names it passes to `codex exec -m`.

**`defaults`**: `dispatch` (the default `dispatch.model`) and `eval` (the
model that judges rule evals). Also `pricesAsOf` and the cache write
factors of D77.

A model has a price only where the provider bills per token. The Codex
models are on a plan, so they have no price. D77 already counts a model
with no price by its tokens only.

## What reads the registry

All code that needs a model list reads `tools/models.json` through one
typed loader, `tools/models.ts`. The loader checks the file when it reads
it. It refuses these cases:

- Two entries with the same name.
- A `replacedBy` that names no current model.
- An agent that names an unknown model.
- A price with a negative rate.

These readers replace their own lists:

- `cost.ts`: prices and cache write factors.
- `build-rules.ts`: the model part of the vocabulary and `REQUIRES`.
- `deploy.ts` and `wizard.ts`: the default `--models` list, which is every
  current model.
- `settings.ts`: the default `dispatch.model`.
- `eval-rules.ts`: the eval model.

A retired model stays in the registry. Then `check` can find it in text,
and `update` knows what replaces it. Code ignores retired models, except for
prices: a retired model keeps its price, so the messages it sent before it was
retired still have a cost.

## What `ledger models check` checks

`check` reads the markdown of the ledger repo and compares it with the
registry. It prints each drift with its file and line, and exits 1 on any
drift. It checks these places:

1. Every agent in `agents`: the frontmatter `model:` is the `id` of its
   model, and `effort:` is its effort.
2. Every Codex wrapper: each `-m <engine>` names one of its `engines`. Its
   description prefix (`gpt-6.2:`) matches the family of its first engine.
3. The rank table in `notes/model-routing.md`. It is a generated region
   between `<!-- models:rank -->` and `<!-- /models:rank -->`. It must be
   the same, byte for byte, as the table the registry renders.
4. Needs tags in `rules/`, `notes/` and `agents/`: every model name in a tag
   is a current model.
5. Retired names: no `name` or `id` of a retired model is in `rules/`,
   `notes/` or `agents/`, as a whole word.

These files are history. They name old models on purpose, so `check` skips
them: `notes/model-routing-rationale.md`, `DECISIONS.md`, `llp/` and
`docs/`.

`check` does not judge prose. A sentence such as "Judged work → opus-5.5"
is the operator's. `check` only makes sure that the sentence names no
retired model.

## What `ledger models update` changes

`update` changes the registry and rewrites every checked file to match it.
After an update, `check` passes. Each kind of change is a subcommand:

- `add <name> --id <id> --provider <p> [price, rank and requires options]`:
  adds a current model and rewrites the rank table.
- `price <name> --price <input>,<output>,<cacheRead>`: sets a price, in USD
  per million tokens, and `pricesAsOf`.
- `retire <name> --replaced-by <new>`: marks the model retired and keeps its
  price. Agents and defaults that used it move to the new model. In every
  checked file, it replaces each whole-word `name` and `id` of the old model
  with those of the new one. Then it rewrites the generated places.
- `lane <agent> [--model <name>] [--effort <e>] [--engine <name>]`: changes
  a lane, then rewrites that agent's frontmatter and `-m` flags.

Each subcommand takes `--dry-run`. With it, `update` prints a unified diff
of every file it would change and writes nothing. Without it, `update`
writes the registry and the files, then runs `check`.

`list` prints every current model with its id, price and the agents that
use it. `--retired` adds retired models. `--json` prints the registry view
as JSON.

## The repo `ledger models` works on

`ledger models` works on the ledger repo that holds the current directory.
`--root <dir>` names another one. If the root has no `tools/models.json`,
the command exits 2 with a message. The deployed copies in `~/.claude` change
only when the operator deploys, the same as for every other change to
agents, rules and notes.

## Alternatives not taken

- **A TypeScript registry.** It gives types without a loader. But `update`
  must write the registry, and a program can write JSON safely but not TS.
- **Generate every markdown file from templates.** This removes drift, but
  then prose would live in templates far from where it is read. Only the
  rank table and the frontmatter values are true data, so only they are
  generated or rewritten.
- **Check prose for every model name.** Prose names models in many forms,
  such as "Opus" or "the Codex models". A check on that would report false
  drift. `check` looks only for retired names, which must not be there in any
  form it can see.

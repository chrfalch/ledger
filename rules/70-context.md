## Context discipline

Everything read is paid for again on every later turn.

- Read the whole file when you need most of it, else a range.
- Never re-read a file already in this session's context. Scroll back instead.
- Narrow output at the source (`grep -n`, `head`, `--name-only`).
- Run `ledger show --section <name>` only for a part you need, or when a
  `/ledger:` command says to.

## Editing files

- Default to `Edit`; a short script fits where it replaces many edits.
- Write the ledger only with `ledger notes`. Put all the items of one update in
  one `ledger notes batch`. `stage` and `label` still run as separate commands.

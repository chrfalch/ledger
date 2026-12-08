## Context discipline

Everything read is paid for again on every later turn.

- Read ranges, not whole files (`Read` with `offset`/`limit`), except files under ~200 lines.
- Never re-read a file already in this session's context. Scroll back instead.
- Narrow output at the source (`grep -n`, `head`, `--name-only`).
- Run `ledger show` only when you need the ledger's plan, decisions or reports,
  or a `/ledger:` command says to.

## Editing files

- Change a file with `Edit`; a script fits only a mechanical change across many files.
- Write the ledger only with `ledger notes`. Put all the items of one update in
  one `ledger notes batch`. `stage` and `label` still run as separate commands.

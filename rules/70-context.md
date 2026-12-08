## Context discipline

Everything read stays in context and is paid for again on every later turn.

- Read ranges, not whole files (`Read` with `offset`/`limit`), except files under ~200 lines.
- Never re-read a file already in this session's context. Scroll back instead.
- Narrow output at the source (`grep -n`, `head`, `--name-only`).
- Read the ledger with `ledger show` only when you need its plan, decisions or
  reports, or when a `/ledger:` command says to.

## Editing files

- Change a file with `Edit`, not a replacement script; a script fits only a
  mechanical change across many files.
- Write the ledger with `ledger notes`, one item per command, never by editing its files.

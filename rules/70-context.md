## Context discipline

Everything read stays in context and is paid for again on every later turn of the
session. Measured over eight weeks of one operator's own sessions: 86% of spend
is context re-read, 14% is generation — 257 tokens read for every one written.
Your own ratio will differ. Its direction will not. Before pulling something in,
ask whether you need all of it.

- Read ranges, not whole files. Use `Read` with `offset`/`limit`, or `sed -n '120,180p'`.
  Reserve whole-file reads for files under ~200 lines.
- Never re-read a file already in this session's context. Scroll back instead.
- The session start gives a short report on the task, not the whole ledger. Read the ledger
  with `ledger show` when you need its plan, decisions or reports, or when a `/ledger:` command says to.
- Narrow output at the source — `grep -n`, `head`, `--name-only` — rather than reading
  everything and filtering afterwards.

## Editing files

- Use `Edit` to change a file. Do not write a `python3 - <<PY` or `node -e` script to
  perform a string replacement: it costs more, fails opaquely, and returns stdout
  instead of a diff.
- A script is the right tool only for a mechanical change across many files at once.
  For one file, or a handful, use `Edit`.
- Write the ledger with `ledger notes`, not with `Edit` or a heredoc into its file.
  Put all the items of one update in one `ledger notes batch`. `stage` and `label`
  still run as separate commands. Never edit the files of the ledger store.

---
description: Deploy the latest main of the ledger repo on this machine, and say which open Claude Code sessions need /reload-plugins.
---

The arguments: `$ARGUMENTS`. This command takes none of its own. When there
are any and nothing in this prompt says what they mean, say in one line that
`/ledger:deploy` takes no arguments, and stop.

1. Run `ledger deploy --latest --json` with Bash, with `timeout` 600000.
   On `"ok": true`, say in plain words:
   - the deployed `commit` and its `subject`;
   - whether main moved: from `from` to `to` when the two differ, or
     already up to date when they are the same;
   - each mod in `reinstalled` and `installed`;
   - when `restartedServe` is true, that the task page server was restarted,
     so it runs the new version;
   - each line of `warnings`, with the fix it names.

   On `"ok": false`, give the `error` in plain words. It starts with
   "Nothing deployed" when `bin/deploy` did not run. Do not run it
   again, never pass `--force`, and do not change the main checkout.

   An `"ok": false` report with `from` and `to` stopped after the
   fast-forward. When `from` and `to` differ, say that the main checkout
   moved from `from` to `to`; when they are the same, say that it was
   already up to date. Then name each mod in `reinstalled` and `installed`,
   and each line of `warnings`, as for `"ok": true`.
2. When `needsReload` is true, also after `"ok": false`, say in one line
   that each open Claude Code session must run `/reload-plugins` to load the
   new version, this one too.

---
description: Deploy the latest main of the ledger repo on this machine, and reload the open Claude threads in T3. With --machine, start the deploy on another machine linked in T3.
argument-hint: "[--machine <name>]"
---

The arguments: `$ARGUMENTS`. With `--machine <name>`, go to step 4.

1. Run `ledger deploy --latest --json` with Bash, with `timeout` 600000.
   On `"ok": true`, say in plain words:
   - the deployed `commit` and its `subject`;
   - whether main moved: from `from` to `to` when the two differ, or
     already up to date when they are the same;
   - each mod in `reinstalled` and `installed`;
   - each line of `warnings`, with the fix it names.

   On `"ok": false`, give the `error` in plain words. It starts with
   "Nothing deployed" when `bin/deploy` did not run. Do not run it
   again, never pass `--force`, and do not change the main checkout.

   An `"ok": false` report with `from` and `to` stopped after the
   fast-forward. When `from` and `to` differ, say that the main checkout
   moved from `from` to `to`; when they are the same, say that it was
   already up to date. Then name each mod in `reinstalled` and `installed`,
   and each line of `warnings`, as for `"ok": true`.
2. When `needsReload` is true, also after `"ok": false`, reload the open
   threads as in step 3.
3. Only when step 2 sends you here: load `mcp__t3-code__t3_thread_list`,
   `mcp__t3-code__t3_thread_send`, `mcp__t3-code__t3_thread_wait` and
   `mcp__t3-code__t3_thread_read` with ToolSearch. If one is missing, say T3
   is not available, so the threads cannot be reached, and every open
   Claude Code session needs `/reload-plugins`. Otherwise, ask the
   operator nothing:
   - Call `t3_thread_list` with `allProjects` true. Follow `cursor` until
     the last page. Keep each thread whose `providerInstanceId` is
     `claudeAgent` and that is not `archived` and not `settled`. Other
     providers do not load this plugin. Leave out `includeSubagents`, so
     subagent threads are not listed.
   - Call `t3_thread_send` for each kept thread, this thread too, with
     `message` `/reload-plugins` and `mode` `queue`. An idle thread reloads
     at once; a thread in a turn reloads when the turn ends. Never use the
     modes steer, restart or auto: they interrupt a turn.
   - For each send with `delivery` `started`, call `t3_thread_wait` with its
     `runId` and `timeoutMs` 15000, then `t3_thread_read`. Never wait on a
     `queued` send: this thread is one of them, and would wait on itself.
   - Give one line per thread, by its `link`: reloaded, when the reply
     starts with `Reloaded:`; reloads when its current turn ends, when the
     send was `queued`; or failed, with the send error, the timeout or the
     reply. A failed thread still needs `/reload-plugins` from the operator.
   - Then say in one line that Claude Code sessions outside T3, and other
     machines, are not reached. Outside T3 they need `/reload-plugins` by
     hand; a deploy on another machine, as in step 4, reloads its threads.
4. With `--machine <name>`, do not deploy here. The other machine must
   already have a version of the ledger plugin with `/ledger:deploy`. If it
   does not, the operator deploys there once by hand with `bin/deploy`. Load
   `mcp__t3-code__t3_environment_links`, `mcp__t3-code__t3_project_list` and
   `mcp__t3-code__t3_thread_launch` with ToolSearch. If one is missing, say
   in one line that `/ledger:deploy --machine` works only in T3, and stop.
   - Call `t3_environment_links`. When no linked environment has the name
     <name>, list the names it has, and stop. When it does not answer now,
     say so, and stop.
   - Call `t3_project_list` with that `environmentId`. Pick the project of
     the ledger repo. When there is none, say so, and stop.
   - Call `t3_thread_launch` with that `environmentId` and `projectId`,
     `title` `Deploy ledger`, `runtimeMode` `approval-required`, and
     `message` `/ledger:deploy`.
   - Give the link of the new thread. Tell the operator to approve the
     deploy on that machine.

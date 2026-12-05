/** The line the ledger mod puts in the arguments of go.md and next.md when nothing starts the new session by itself. */
export const CONTINUE_TYPED = 'continue: typed'

/** What T3 Code adds under the continue line: queue `go <slug>` in a fresh run of this thread, which T3 starts once the turn ends. */
export const queueInstruction = (slug: string): string =>
  `This session runs in T3 Code, which can start the new session by itself: call mcp__t3-code__t3_thread_list and take its currentThreadId; then, as the last tool call of this turn, call mcp__t3-code__t3_thread_send with that threadId, message exactly "go ${slug}", mode "queue" and freshContext true. When both calls succeed, your last line says the task continues in a fresh session of this thread by itself, so the operator types nothing. If either tool is missing or a call fails, your last line tells the operator to type: go ${slug}`

/** What T3 Code adds before the steps of deploy.md: `--machine`, and a reload of every open Claude thread. */
export const DEPLOY_IN_T3 = `This session may run in T3 Code, which the ledger-t3 mod serves. It changes the steps below in two ways.

- With \`--machine <name>\` in the arguments, do not deploy here, and follow
  none of the steps below. The other machine must already have a version of
  the ledger plugin with \`/ledger:deploy\`. If it does not, the operator
  deploys there once by hand with \`bin/deploy\`. Load
  \`mcp__t3-code__t3_environment_links\`, \`mcp__t3-code__t3_project_list\` and
  \`mcp__t3-code__t3_thread_launch\` with ToolSearch. If one is missing, say
  in one line that \`/ledger:deploy --machine\` works only in T3, and stop.
  - Call \`t3_environment_links\`. When no linked environment has the name
    <name>, list the names it has, and stop. When it does not answer now,
    say so, and stop.
  - Call \`t3_project_list\` with that \`environmentId\`. Pick the project of
    the ledger repo. When there is none, say so, and stop.
  - Call \`t3_thread_launch\` with that \`environmentId\` and \`projectId\`,
    \`title\` \`Deploy ledger\`, \`runtimeMode\` \`approval-required\`, and
    \`message\` \`/ledger:deploy\`.
  - Give the link of the new thread. Tell the operator to approve the
    deploy on that machine.
- When a step below says that the open sessions need \`/reload-plugins\`,
  reload the open threads instead. Load \`mcp__t3-code__t3_thread_list\`,
  \`mcp__t3-code__t3_thread_send\`, \`mcp__t3-code__t3_thread_wait\` and
  \`mcp__t3-code__t3_thread_read\` with ToolSearch. If one is missing, say T3
  is not available, so the threads cannot be reached, and every open
  Claude Code session needs \`/reload-plugins\`. Otherwise, ask the
  operator nothing:
  - Call \`t3_thread_list\` with \`allProjects\` true. Follow \`cursor\` until
    the last page. Keep each thread whose \`providerInstanceId\` is
    \`claudeAgent\` and that is not \`archived\` and not \`settled\`. Other
    providers do not load this plugin. Leave out \`includeSubagents\`, so
    subagent threads are not listed.
  - Call \`t3_thread_send\` for each kept thread, this thread too, with
    \`message\` \`/reload-plugins\` and \`mode\` \`queue\`. An idle thread reloads
    at once; a thread in a turn reloads when the turn ends. Never use the
    modes steer, restart or auto: they interrupt a turn.
  - For each send with \`delivery\` \`started\`, call \`t3_thread_wait\` with its
    \`runId\` and \`timeoutMs\` 15000, then \`t3_thread_read\`. Never wait on a
    \`queued\` send: this thread is one of them, and would wait on itself.
  - Give one line per thread, by its \`link\`: reloaded, when the reply
    starts with \`Reloaded:\`; reloads when its current turn ends, when the
    send was \`queued\`; or failed, with the send error, the timeout or the
    reply. A failed thread still needs \`/reload-plugins\` from the operator.
  - Then say in one line that Claude Code sessions outside T3, and other
    machines, are not reached. Outside T3 they need \`/reload-plugins\` by
    hand; a deploy on another machine, with \`--machine\`, reloads its threads.`

/** The lines /ledger:help gains in T3 Code. */
export const HELP_IN_T3 = [
  "- `/ledger-t3:fleet <parent>` — In T3, work through the child tasks of a parent task: start each child task that can start in its own thread, up to `fleetParallel` in `~/.claude/ledger-settings.json` at a time (2 by default). Questions in those threads that have a recommended option are answered with it and logged in the parent ledger; the others come to you. The agent starts it when you ask for a fleet on a parent task, and again in the same thread each time a child task is retired.",
  '- In T3, `/ledger:deploy` also reloads the open Claude threads in T3, and `/ledger:deploy --machine <name>` starts the deploy on another machine linked in T3, where the operator approves it.',
].join('\n')

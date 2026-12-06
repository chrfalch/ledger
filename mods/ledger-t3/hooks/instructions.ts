import { launchTarget, type DispatchCandidate, type DispatchTask } from './cli'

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

/** The ledger mod's option in go.md's question for a stop that only a person can clear. */
export const FIXED_IT_OPTION = 'I fixed it'

/** The options of the question where to start a backlog task; a pick lets the model run /ledger:go <slug> --dispatch or --here once. */
export const startOnOption = (host: string): string => `Start on ${host}`
export const START_HERE_OPTION = 'Start here'

/** The field go.md gets for another machine picked for a backlog task. */
export const DISPATCH_FIELD = 'dispatch:'

/** What T3 Code adds before go.md when its arguments hold a `dispatch:` line. */
export const DISPATCH_IN_T3 = `This session runs in T3 Code, which the ledger-t3 mod serves. The arguments below hold a \`dispatch:\` line. It names another machine that suits the backlog task better than this one, with how many threads run there and here, of how many each runs at full load: \`<machine> (running threads: <n> of <capacity> there, <n> of <capacity> here)\`. Nothing was started, and the session does not clear.

Change no files, and follow none of the steps below. Ask the operator with
AskUserQuestion where to start the task. Name the task by its \`task:\`
value, the machine, and the running threads there and here: the hook takes
an answer only to a question that names the task. Give three options, where
\`<machine>\` is the machine the line names and \`<task>\` is the \`task:\`
value:

1. "${startOnOption('<machine>')} (Recommended)", described as starting the task in a
   new T3 thread on that machine, while this session stays as it is. If
   picked, run \`/ledger:go <task> --dispatch\`, and give the reply's link to
   the new thread.
2. "${START_HERE_OPTION}", described as starting the task in this session as usual. If
   picked, run \`/ledger:go <task> --here\`.
3. "Close", described as starting nothing. If picked, say that nothing
   changed, and stop.

Run \`--dispatch\` or \`--here\` only for the option the operator picked: the
hook refuses any other.`

// bin/ledger and T3 errors may end without a period.
const sentence = (text: string): string => text.replace(/[.\s]*$/, '.')

export const DISPATCH_UNPICKED = `/ledger:go --dispatch and --here answer the operator's pick of the machine for a task, so the model may run one only right after the operator picks it, for that task. Nothing was started. First ask the operator with AskUserQuestion, with the options "${startOnOption('<machine>')} (Recommended)", "${START_HERE_OPTION}" and "Close".`

export const LAUNCH_FROM_SUBAGENT =
  "Only the main session can launch a T3 thread that runs /ledger:go <slug>@<key> --here, as only it holds the operator's pick of the machine. Nothing was launched."

/** Beside a prompt in which another machine's T3 thread starts a task here; the model may run its /ledger:go --here this turn. */
export const relayedHereMessage = (target: string): string =>
  `Another machine picked this machine for ${target} and started this thread for it. Run /ledger:go ${target} --here now with the Skill tool, before anything else.`

const loadText = (candidate: DispatchCandidate | undefined): string =>
  candidate === undefined || candidate.busy === null ? 'unknown' : `${candidate.busy} of ${candidate.capacity}`

/** The `dispatch:` line: the picked machine, and how many threads run there and on this machine, of how many each runs at full load. */
export const dispatchLine = (host: string, there: DispatchCandidate | undefined, here: DispatchCandidate | undefined): string =>
  `${DISPATCH_FIELD} ${host} (running threads: ${loadText(there)} there, ${loadText(here)} here)`

/** A pick of this machine that asks the operator first, with `reason`, as when no machine has the memory for a heavy task. */
export const askHereMessage = (target: string, reason: string): string =>
  `${sentence(reason)} Nothing was started. Tell the operator this reason. Only the operator can start it here: the operator may type /ledger:go ${target} --here to start it here.`

export const launchedMessage = (task: DispatchTask, host: string, thread: string): string =>
  `Started ${task.slug} on ${host}: a new T3 thread there runs /ledger:go ${launchTarget(task)} --here: ${thread}. This session and its task are unchanged, and nothing was claimed here.`

export const launchFailedMessage = (slug: string, host: string, error: string): string =>
  `Could not start ${slug} on ${host}. ${sentence(error)} Nothing was started.`

export const dispatchFailedMessage = (target: string, error: string): string =>
  `Could not start ${target} on the machine offered for it. ${sentence(error)} Nothing was started.`

export const startedCleanupFailedMessage = (target: string, host: string, error: string): string =>
  `Started ${target} on ${host} in a new T3 thread, but clearing the launch pass afterwards failed. ${sentence(error)} The thread runs the task. Do not start ${target} again.`

/** A failed launch of the operator's pick of `host`, whose offer stays for the rest of the turn. */
export const offerKeptMessage = (failure: string, host: string): string =>
  `${failure} The offer of ${host} is kept for this turn, but the operator's pick is used up. Once the cause is fixed, ask the operator the same question again, with the option "${startOnOption(host)}". No retry runs without that answer.`

export const machineCheckFailedMessage = (target: string, error: string): string =>
  `Could not check which machine should start ${target}. ${sentence(error)} Nothing was started. Type /ledger:go ${target} to try again, or /ledger:go ${target} --here to start it on this machine.`

export const goCheckFailedMessage = (error: string): string =>
  `Could not check this session's pick of a machine for /ledger:go. ${sentence(error)} Nothing was started.`

export const noDispatchOfferMessage = (target: string): string =>
  `This session offered no other machine for ${target}, so nothing was started. Run /ledger:go ${target} to pick one.`

export const offerChangedMessage = (target: string): string =>
  `The machine offered for ${target} changed after the operator picked one, so nothing was started. Run /ledger:go ${target} again and ask the operator where to start it.`

export const offeredTaskChangedMessage = (target: string): string =>
  `The offer for ${target} now starts another task for ${target} than the one the operator picked a machine for, so nothing was started. Run /ledger:go ${target} again and ask the operator where to start it.`

export const pickWithoutTaskMessage = (target: string, host: string): string =>
  `ledger dispatch pick picked ${host} for ${target} but named no task to start there, so nothing was started here or there.`

export const launchUnpickedMessage = (target: string): string =>
  `A thread that runs /ledger:go ${target} --here starts ${target} on its machine, and the operator did not pick that machine for ${target}, or the machine offered for it changed after the pick. Nothing was launched. Run ledger dispatch pick for it again and ask the operator where to start it. The launch's message names the task as <task.slug>@<task.key> from the pick.`

/** What a child task's session gets after `ledger task pr` in T3 Code: watch the PR from this thread until it merges. */
export const prWatchInstruction = (url: string): string => `This child task runs in T3 Code, so this thread watches its PR. Load watch_pull_request with ToolSearch. Call it for ${url} with until "merged", then end the turn. Do not poll.

When the watch wakes this session, load pull_request_read with ToolSearch and read the PR's checks, reviews and merge state. Then:
- Failed checks, a review that asks for changes, or a merge conflict: run \`ledger notes stage review fail --back build\`, fix it, and push. Then verify and review again. The watch stays on across pushes.
- Checks and review passed: ask the question \`ledger task gate merge\` prints. Merge only on the operator's answer.
- Merged by someone else: run \`ledger task done\`, then follow End of task.

Ask any question with AskUserQuestion as usual. It reaches the parent thread.`

export const statusFailedMessage = (error: string): string => `Could not list the T3 threads. ${sentence(error)}`

/** The lines /ledger:help gains in T3 Code. */
export const HELP_IN_T3 = [
  '- `/ledger-t3:status` — In T3, list the threads on every machine linked in T3 that answers, with what needs you first: a question, a permission prompt, a failure or a thread gone quiet. Each thread shows its ledger task. It only reads, and changes nothing.',
  "- `/ledger-t3:fleet <parent>` — In T3, work through the child tasks of a parent task: start each child task that can start in its own thread, up to `fleetParallel` in `~/.claude/ledger-settings.json` at a time (2 by default), on another machine when `ledger dispatch pick` picks one. Questions in those threads that have a recommended option are answered with it and logged in the parent ledger; the others come to you. The agent starts it when you ask for a fleet on a parent task, and again in the same thread each time a child task is retired.",
  '- In T3, `/ledger:deploy` also reloads the open Claude threads in T3, and `/ledger:deploy --machine <name>` starts the deploy on another machine linked in T3, where the operator approves it.',
].join('\n')

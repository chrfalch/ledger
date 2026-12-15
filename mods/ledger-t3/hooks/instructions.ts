import { launchTarget, relayedGo, type DispatchCandidate, type DispatchTask, type Moved, type ProjectSetup, type TaskStart } from './cli'
import type { SetUp } from './t3'

/** The line the ledger mod puts in the arguments of go.md and next.md when nothing starts the new session by itself. */
export const CONTINUE_TYPED = 'continue: typed'

/**
 * The start of the line the ledger mod puts right under CONTINUE_TYPED, before the slug, which tells the model that the
 * operator runs /clear, then types `go <slug>`. tests/ledger-t3-continue-typed.test.ts checks it against the ledger mod.
 */
export const CONTINUE_TYPED_FALLBACK = 'Nothing starts the new session by itself, so your last line tells the operator to run /clear, then type: go '

/** What T3 Code puts under the continue line: queue `go <slug>` in a fresh run of this thread, which T3 starts once the turn ends. */
export const queueInstruction = (slug: string): string =>
  `This session runs in T3 Code, which can start the new session by itself: call mcp__t3-code__t3_thread_list and take its currentThreadId; then, as the last tool call of this turn, call mcp__t3-code__t3_thread_send with that threadId, message exactly "go ${slug}", mode "queue" and freshContext true. When both calls succeed, your last line says the task continues in a fresh session of this thread by itself, so the operator types nothing. If either tool is missing or a call fails, your last line tells the operator to run /clear, then type: go ${slug}`

/** The log line when the add-on could not queue `go <slug>` for a typed /ledger:go; `thread` is the calling thread, when known. */
export const notQueuedInT3Message = (slug: string, why: string, thread?: string): string =>
  `ledger-t3 did not queue "go ${slug}" in a fresh run of this T3 thread. ${sentence(why)} To continue without typing, call mcp__t3-code__t3_thread_send with threadId ${thread ?? 'the currentThreadId of mcp__t3-code__t3_thread_list'}, message "go ${slug}", mode "queue" and freshContext true.`

export const newTaskNotQueuedMessage = (slug: string): string =>
  `ledger-t3 did not queue "go ${slug}" in a fresh run of this T3 thread: ${slug} is a new task, which go.md may not have made.`

/** The log file's line on who queued `go <slug>` for a completed typed /ledger:next or /ledger:go, if anyone did. */
export const queuedByMessage = (mode: 'next' | 'go', slug: string, by: 'the model' | 'ledger-t3' | undefined): string =>
  `/ledger:${mode} ${slug} completed, and ${by ?? 'neither the model nor ledger-t3'} queued "go ${slug}" in a fresh run of this T3 thread.`

/** The log line when go.md or next.md asks for the queue instruction and the add-on cannot give it. */
export const instructionLeftOutMessage = (skill: string, why: string): string =>
  `ledger-t3 left the instruction to queue "go <slug>" out of /${skill}. ${sentence(why)}`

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

/** The labels that pick `option` in a question box: as given, or marked as the recommended one. */
export const labelsOf = (option: string): string[] => [option, `${option} (Recommended)`]

/** The ledger mod's option in go.md's question for a stop that only a person can clear. */
export const FIXED_IT_OPTION = 'I fixed it'

/** The ledger mod's option in the clear-point question, whose pick lets the model start /ledger:next once. */
export const CLEAR_POINT_OPTION = 'Save, clear and continue'

/** What a child's model is told when the prompt is its parent's pick of the clear point. */
export const parentPickedClearMessage = (thread: string): string =>
  `The parent task's T3 thread ${thread} answered your clear-point question for the operator with "${CLEAR_POINT_OPTION}". Run /ledger:next with the Skill tool now.`

/** The options of the question where to start a backlog task; a pick lets the model run /ledger:go <slug> --dispatch or --here once. */
export const startOnOption = (host: string): string => `Start on ${host}`
export const START_HERE_OPTION = 'Start here'

/** The field go.md gets for another machine picked for a backlog task. */
export const DISPATCH_FIELD = 'dispatch:'

/** The field go.md gets beside `dispatch:` for a /ledger:go --new-thread run: the name of this machine. */
export const NEW_THREAD_FIELD = 'new-thread:'

const NO_PROJECT_HERE = 'T3 has no project here'

/** The `new-thread:` line: this machine, and with `noProject` the repo it has no project for, and why. */
export const newThreadLine = (host: string, noProject?: { key: string; why: string }): string =>
  `${NEW_THREAD_FIELD} ${host}${noProject === undefined ? '' : ` (${NO_PROJECT_HERE} for ${noProject.key}, and ${noProject.why})`}`

/** The field go.md gets after `new-thread:` when the pick of this machine asks for a reason, as an away window. */
export const REASON_FIELD = 'reason:'

const ANSWER_LIMITS = `The machine may be one \`ledger dispatch pick\` left out for a reason a person may override, such
as the operator's disabled flag, an away window, low disk or too little
memory for a heavy task; the reply then says that reason. The hook refuses
an answer that names two machines, one that asks, such as "is <machine>
free?", one that turns a machine down, such as "not <machine>", "don't use
<machine>" or "Close", and a machine T3 cannot start the task on. Ask again after any of them.`

const ON_ONLY_OPERATOR = `Never run \`/ledger:go <task> --on <machine>\`: only the
operator may type it, to start the task on that machine with no question.`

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

The operator may also type a machine's name in the Other box, such as "use
<machine> please". An answer that names exactly one machine counts as the
pick of that machine: if it names this machine, run \`/ledger:go <task>
--here\`; otherwise run \`/ledger:go <task> --dispatch\`. ${ANSWER_LIMITS}

Run \`--dispatch\` or \`--here\` only for the pick the operator made: the hook
refuses any other. ${ON_ONLY_OPERATOR}`

/** What T3 Code adds before go.md when its arguments hold a \`dispatch:\` line and a \`new-thread:\` line. */
export const DISPATCH_NEW_THREAD_IN_T3 = `This session runs in T3 Code, which the ledger-t3 mod serves. The operator asked to start the backlog task in a new T3 thread. It goes on in this session only when the pick is this machine and \`ledger task start\` finds this session can carry it on: it runs in the task's checkout and holds no other task. The arguments below hold a \`dispatch:\` line and a \`new-thread:\` line. The \`dispatch:\` line names the machine that suits the task best, which may be this one, with how many threads run there and here, of how many each runs at full load: \`<machine> (running threads: <n> of <capacity> there, <n> of <capacity> here)\`. The \`new-thread:\` line names this machine, and says "${NO_PROJECT_HERE}" when no new thread can open on it. A \`reason:\` line, when there is one, says why the pick asks. Nothing was started, and the session does not clear.

Change no files, and follow none of the steps below. Ask the operator with
AskUserQuestion where to start the task. Name the task by its \`task:\`
value, the machine, the running threads there and here, and the reason
when there is one: the hook takes an answer only to a question that names
the task. Give these options, where \`<machine>\` is the machine the
\`dispatch:\` line names and \`<task>\` is the \`task:\` value:

1. "${startOnOption('<machine>')} (Recommended)", described as starting the task in a
   new T3 thread on that machine. If picked, run
   \`/ledger:go <task> --dispatch\`, and give the reply's link to the new
   thread. If the reply is go.md's steps instead, the task goes on in this
   session: follow the steps below then.
2. "${START_HERE_OPTION}", described as starting the task in a new T3 thread on this
   machine, while this session stays as it is. Leave it out when
   \`<machine>\` is this machine, or when the \`new-thread:\` line says
   "${NO_PROJECT_HERE}". If picked, run \`/ledger:go <task> --dispatch\` too,
   and give the reply's link.
3. "Close", described as starting nothing. If picked, say that nothing
   changed, and stop.

The operator may also type a machine's name in the Other box, such as "use
<machine> please". An answer that names exactly one machine, this one
included, counts as the pick of that machine: run
\`/ledger:go <task> --dispatch\`. ${ANSWER_LIMITS}

A pick starts the task in a new thread, unless it goes on in this session as
above. Never run
\`/ledger:go <task> --here\` for this question: the hook refuses it. Run
\`--dispatch\` only for the pick the operator made. ${ON_ONLY_OPERATOR}`

// bin/ledger and T3 errors may end without a period.
export const sentence = (text: string): string => text.replace(/[.\s]*$/, '.')

/** A model's /ledger:go --on, which only the operator may type. */
export const onByModelMessage = (target: string): string =>
  `Only the operator may name the machine for a task with /ledger:go ${target} --on <machine>. Nothing was started. Run /ledger:go ${target}, and ask the operator the question where to start it: the operator may type the machine's name in the Other box.`

/** A /ledger:go --new-thread that also names where to start the task with `word`. */
export const newThreadMixMessage = (target: string, word: string): string =>
  `/ledger:go ${target} --new-thread leaves the machine to the pick, so it takes no ${word}. Nothing was started. Run /ledger:go ${target} --new-thread alone.`

/** A /ledger:go --new-thread whose task could not start in a new thread, which never starts it in this session. */
export const noNewThreadMessage = (target: string, why: string): string =>
  `Could not start ${target} in a new T3 thread. ${sentence(why)} No new T3 thread was opened. Nothing was started.`

export const NO_MACHINE_HERE = 'T3 names no machine for this session.'

/** A --new-thread run of a parent, whose children report to the thread its /ledger:go runs in. */
export const parentNewThreadMessage = (parent: string): string =>
  noNewThreadMessage(
    parent,
    `${parent} is a parent task, and its children report to the thread that runs /ledger:go ${parent}. ledger-t3 cannot open that thread for it`,
  ) + ` Run /ledger:go ${parent} in the T3 thread that should run its children: a new thread you open, or this one.`

export const parentCheckFailedMessage = (target: string, error: string): string =>
  noNewThreadMessage(target, `Could not check whether ${target} is a parent task: ${error}`)

export const ON_USAGE =
  '/ledger:go takes --on and its machine last, before any --from, and with no --here or --dispatch: /ledger:go <task> --on <machine>. Nothing was started.'

/** An operator's /ledger:go --take-over --on another machine: a take-over starts the task on this machine. */
export const onTakeOverMessage = (target: string, host: string): string =>
  `A take-over starts ${target} on this machine, so it cannot name ${host}. Nothing was started. Type /ledger:go ${target} --take-over to take it over here.`

/**
 * An operator's /ledger:go --on a machine `ledger dispatch pick` left out for a requirement, which naming it does not
 * override. A reason such as the parent's rule names the task and the machine itself, so it stands alone.
 */
export const onExcludedMessage = (target: string, host: string, reason: string): string =>
  `${reason.includes(` cannot start on ${host}: `) ? sentence(reason) : `Could not start ${target} on ${host}: ${sentence(reason)}`} Naming a machine overrides advice, such as the operator's disabled flag, an away window, low disk or too little memory, but not a requirement such as this one. Nothing was started.`

/**
 * A task `ledger dispatch pick` found no machine for, as this one fails a requirement, `reason`, and no other one is
 * eligible; `advised` are the machines it left out only for advice. `typeOn` adds the operator's --on that starts the task
 * on one of them all the same; a child's line gives none, as that start would not link the child to its parent.
 */
export const noMachineMessage = (target: string, reason: string, advised: readonly { pick: { host: string }; reason: string }[], { typeOn }: { typeOn: boolean }): string => {
  if (advised.length === 0) return `${sentence(reason)} No machine can start ${target} now, so nothing was started.`
  const hosts = advised.map(({ pick, reason }) => `${pick.host}: ${reason}`).join('; ')
  const on = advised.length === 1 ? advised[0].pick.host : '<machine>, naming one of them,'
  return `${sentence(reason)} Left out only for advice: ${hosts}.${typeOn ? ` Type /ledger:go ${target} --on ${on} to start it there all the same.` : ''} Nothing was started.`
}

/** An operator's /ledger:go --on a machine `ledger dispatch pick` does not know; `hosts` are those that can start the task. */
export const onUnknownMessage = (target: string, host: string, hosts: readonly string[]): string =>
  `ledger dispatch pick knows no machine ${host} for ${target}, so nothing was started. The machines it can start ${target} on: ${hosts.join(', ')}.`

/** An operator's --on `host` for a task that a start under way, or a launch its parent notes, holds, as `reason` says. */
export const onUnderWayMessage = (host: string, reason: string): string => `${sentence(reason)} Nothing was started on ${host}. This session and its task are unchanged.`

/** Why `ledger dispatch pick` left out `host`, where a task started all the same because the operator named it. */
export const overrideNote = (host: string, reason: string): string => `${host}: ${reason} — started there because the operator named it.`

/**
 * The deny for a model's --dispatch or --here with no operator pick of a live offer, as when the offer ended with its turn.
 * A started task comes first: no go offers it, and a plain go would run `ledger go` of it in this session.
 */
export const dispatchUnpickedMessage = (target: string): string =>
  `Nothing was started. /ledger:go --dispatch and --here answer the operator's pick of a machine that a /ledger:go offered, so the model may run one only right after the operator picks it, or when that go's own text says to run it. If ${target} was started already, tell the operator, and run nothing for it. Else, if ${target} is a child of a parent task, run /ledger:go <parent>; for any other task, run /ledger:go ${target} with no --dispatch or --here. Each one picks the machine, then starts the task itself or says what to do next, such as what to ask the operator. A /ledger:go <parent> may do the same for its other children that are ready.`

export const LAUNCH_FROM_SUBAGENT =
  "Nothing was launched. Only code launches a T3 thread that runs /ledger:go <slug>@<key> --here, and only the main session holds the operator's pick of the machine. The main session runs /ledger:go <slug> --dispatch, which launches the thread itself."

/** The deny for a T3 launch whose message starts a task any other way than the --here message launchT3Thread sends. */
export const UNTRACKED_TASK_LAUNCH =
  'Nothing was launched. A thread started with this message does not record which thread started it, so its questions would never reach this thread. To start a child of a parent task, run /ledger:go <parent>, which launches each child that is ready. To start any other task, run /ledger:go <slug> with no --dispatch or --here: it picks the machine, then starts the task itself or says what to do next.'

/** The deny for a model's T3 launch or send, from a tool or `t3`, of a start command or a mailbox line, which only ledger code sends. */
export const START_LINE_REFUSED =
  'Nothing was launched or sent. Only ledger code sends a start command or a mailbox line, never a model. A start command opens the message: /ledger:go, /ledger:task with --start, or a go or move line with a #start:, #wake: or #move: id. A #start: id or a #mailbox: line anywhere in the message counts too. A `t3` message in Bash that comes from stdin, a heredoc or a variable, or that holds $ or a backquote, cannot be read, so it is refused as well: send such a message with mcp__t3-code__t3_thread_send or mcp__t3-code__t3_thread_launch, which take it as plain text. To start a task on this machine, run `ledger task start <slug>`, which opens its thread itself. To start it on the machine the operator picked, run /ledger:go <slug> --dispatch.'

/** Beside a prompt in which a T3 thread starts a task here; the model may run its /ledger:go --here this turn. */
export const relayedHereMessage = (target: string, from?: string): string =>
  `${from === undefined ? 'Another machine picked this machine' : 'The T3 thread of its parent task picked this machine'} for ${target} and started this thread for it. Run /ledger:go ${target} --here${from === undefined ? '' : ` --from ${from}`} now with the Skill tool, before anything else.`

const loadText = (candidate: DispatchCandidate | undefined): string =>
  candidate === undefined || candidate.busy === null ? 'unknown' : `${candidate.busy} of ${candidate.capacity}`

/** The `dispatch:` line: the picked machine, and how many threads run there and on this machine, of how many each runs at full load. */
export const dispatchLine = (host: string, there: DispatchCandidate | undefined, here: DispatchCandidate | undefined): string =>
  `${DISPATCH_FIELD} ${host} (running threads: ${loadText(there)} there, ${loadText(here)} here)`

/** A pick of this machine that asks the operator first, with `reason`, as when no machine has the memory for a heavy task. */
export const askHereMessage = (target: string, reason: string): string =>
  `${sentence(reason)} Nothing was started. Tell the operator this reason. Only the operator can start it here: the operator may type /ledger:go ${target} --here to start it here.`

/**
 * A pick of this machine for a child of a parent run that asks the operator first. The operator's /ledger:go --here in
 * this thread would move this session off the parent, so it belongs in a new thread.
 */
export const childAskHereMessage = (target: string, reason: string, parent: string, from?: string): string =>
  `${sentence(reason)} Nothing was started for ${target}. Tell the operator this reason. Only the operator can start it on this machine: the operator may type /ledger:go ${target} --here${from === undefined ? '' : ` --from ${from}`} in a new T3 thread on this machine, not in this thread, which stays on ${parent}.`

export const launchedMessage = (task: DispatchTask, host: string, thread: string, from?: string): string => threadRunsMessage(task, host, relayedGo(task, from), thread)

/** A new T3 thread on `host` that runs `text`, the first message it was launched with. */
const threadRunsMessage = (task: DispatchTask, host: string, text: string, thread: string): string =>
  `Started ${task.slug} on ${host}: a new T3 thread there runs ${text}: ${thread}. This session and its task are unchanged, and nothing was claimed here.`

/** A start `ledger task start --on` sent to the mailbox of its host, whose ledger serve opens the work thread there. */
export const requestedThereMessage = ({ slug, repo, host, note }: Extract<TaskStart, { status: 'requested' }>): string =>
  `Asked ${host} to start ${slug}@${repo}: the start waits in its mailbox, and its ledger serve opens the work thread there. This thread gets the outcome once ${host} reports it. This session and its task are unchanged, and nothing was claimed here.${note === undefined ? '' : ` Note: ${sentence(note)}`}`

/** The start line `ledger task start --on` gave, launched on its machine in a new T3 thread. */
export const startLineLaunchedMessage = (task: DispatchTask, host: string, line: string, thread: string): string => threadRunsMessage(task, host, line, thread)

/** A launch of the start line on `host` that failed, or that T3 answered in no form the mod reads, so a thread may run it there all the same. */
export const startLineInDoubtMessage = (slug: string, host: string, error: string): string =>
  `The launch of ${slug} on ${host} reported no thread, yet it may have opened one there: only a launch never asked of T3 surely opened none. ${sentence(error)} Its start stays reserved for ${host} until a thread there arrives with it, or for 10 minutes, so a new start of ${slug} finds it under way until then. Tell the operator.`

/** Why a launch that surely opened no thread still holds its reservation, until `expires`: drop-start kept it. */
export const startKeptNote = (slug: string, expires: string): string =>
  `Its reservation was kept, so a new start of ${slug} finds it under way until it expires at ${expires}.`

/** Why a launch that surely opened no thread still holds its reservation, until `expires`: the drop of it failed. */
export const startNotDroppedNote = (slug: string, expires: string, error: string): string =>
  `Its reservation could not be dropped, so a new start of ${slug} finds it under way until it expires at ${expires}: ${sentence(error)}`

/**
 * The Claude account a launch's new thread runs on, by its T3 instance id, and why (LLP 0007, "Thread launch"); with no
 * `instanceId`, the pool is not used, and the thread runs on `provider`.
 */
export const accountNote = ({ instanceId, reason }: { instanceId?: string; reason: string }, provider: string): string =>
  instanceId === undefined ? `The new thread runs on ${provider}: ${sentence(reason)}` : `The new thread runs on account ${instanceId} (${reason}).`

/** A launch that runs on `provider`, dispatch.provider, as `ledger dispatch account` failed with `error`. */
export const accountPickFailedNote = (provider: string, error: string): string =>
  `The new thread runs on ${provider}, dispatch.provider, as no Claude account could be picked for it. ${sentence(error)}`

/** What `ledger task start` did for a start on this machine, which goes on in a thread it opened, or in this session. */
export function startedHereMessage(start: Extract<TaskStart, { status: 'started' | 'starting' | 'in-place' }>): string {
  const task = `${start.slug}@${start.repo}`
  switch (start.status) {
    case 'started':
      return `Started ${task} on ${start.host} in a new T3 thread, ${start.thread}: the work goes on there. This session and its task are unchanged, and nothing was claimed here.`
    case 'starting':
      return `Another start of ${task} is under way on ${start.host}, so no new T3 thread was opened. This session and its task are unchanged.`
    case 'in-place':
      return start.worktree === undefined
        ? `${task} goes on in this session, which is the thread of the parent task now. Run /ledger:go ${start.slug} to run its tree.`
        : `${task} goes on in this session, which sits in its checkout and holds no other task. Enter its worktree ${start.worktree} with EnterWorktree, then go on from the Next step of its ledger.`
  }
}

/** Why `ledger task start` did not start the task: its reason, or its question with the options to ask it with. */
export const notStartedHereMessage = (target: string, start: Extract<TaskStart, { status: 'asks' | 'refused' }>): string =>
  noNewThreadMessage(target, start.status === 'refused' ? start.reason : `${start.question} Ask the operator, with the options ${start.options.map(option => `"${option}"`).join(', ')}`)

export const launchFailedMessage = (slug: string, host: string, error: string): string =>
  `Could not start ${slug} on ${host}. ${sentence(error)} No new T3 thread was opened. Nothing was started.`

/** A launch on `host` that T3 gave no answer to, as when the call timed out: its thread may run all the same. */
export const launchUnansweredMessage = (slug: string, host: string, error: string): string =>
  `T3 gave no answer to the launch of ${slug} on ${host}. ${sentence(error)} A new T3 thread for ${slug} may have started there.`

/** Said after a launch T3 gave no answer to, while `target` is marked so that its next launch looks for that thread. */
export const retryLooksNote = (target: string, title: string, host: string): string =>
  `The next launch of ${target} first looks on ${host} for a T3 thread titled ${title}, and starts no second one if it finds it.`

/** Said after a launch T3 gave no answer to, when the mark that makes the next launch look for its thread was not written. */
export const lookFirstNote = (slug: string): string => `Look for that thread in T3 before you start ${slug} again.`

/** A retry that found the thread of the launch T3 gave no answer to, which was launched with `text`. */
export const launchFoundMessage = (task: DispatchTask, host: string, thread: string, text: string): string =>
  `The earlier launch of ${task.slug} on ${host} did start a T3 thread, so no second one was opened. ${threadRunsMessage(task, host, text, thread)}`

/** A start here that found the thread of the launch of `target` on `host` that T3 gave no answer to. */
export const earlierThreadMessage = (target: string, host: string, thread: string): string =>
  `The earlier launch of ${target} on ${host}, which T3 gave no answer to, did start a T3 thread for the task: ${thread}. So nothing was started here, and this session and its task are unchanged.`

/** Where the lookup for the thread of a launch that T3 gave no answer to does not reach: the marks are this session's state. */
const ownCheckNote = (target: string): string => `The check is this session's own, so /ledger:go ${target} in another T3 thread makes no such check.`

/** A start or launch that could not check whether the launch of `target` that T3 gave no answer to started its thread. */
export const threadCheckFailedMessage = (target: string, error: string, { host, title }: { host: string; title: string }): string =>
  `Could not check whether the earlier launch of ${target} on ${host} started a T3 thread. ${sentence(error)} Nothing was started, so that no second thread opens. Each later start of ${target} in this session, but a take-over, checks again: if T3 lists that thread, the start names it and starts nothing; if T3 lists none, the start goes on. Tell the operator to look in T3 on ${host} for a thread titled ${title}. ${ownCheckNote(target)}`

/** A start here of `target` that could not read this session's marks of launches that T3 gave no answer to. */
export const marksUnreadMessage = (target: string, error: string): string =>
  `Could not read this session's marks of launches that T3 gave no answer to, so a T3 thread of ${target} may run already. ${sentence(error)} Nothing was started, so that no second thread opens. Each later start of ${target} in this session, but a take-over, checks again. ${ownCheckNote(target)}`

/** A start that exited 6, as ledger's startNeedsOperatorMessage words it for a start the prompt hook ran. */
export const startNeedsOperatorMessage = (slug: string, host: string, error: string): string =>
  `Could not start ${slug} on ${host}. ${sentence(error)} Nothing was started. A person must act first, so do not start work on ${slug}, and do not run the start again on your own. Put that error in your reply and ask the operator what to do.`

/** Why the pick of an offer that an older version of this mod stored, which names no folder for the thread, launches nothing. */
export const STALE_PICK = 'The offer is from an older version of this mod and names no folder for the thread. Run the same command again for a new pick'

/** Why a launch on `host`, which had no T3 project for the repo, did not start: T3 could not set one up there. */
export const projectSetupFailedMessage = (repoKey: string, host: string, error: string): string =>
  `T3 could not set up a project for ${repoKey} on ${host}: ${error}`

/** Said after a launch on `host` that T3 first set up the project of the repo for; `iconError` when its icon was not set. */
export const projectSetUpNote = ({ repoKey, workspaceRoot }: ProjectSetup, host: string, { cloned, iconError }: SetUp): string => {
  const made = cloned ? `cloned ${repoKey} to ${workspaceRoot} and made it a project` : `made a project of the checkout ${workspaceRoot}`
  return `On ${host}, T3 first ${made}.${iconError === undefined ? '' : ` Its icon was not set. ${sentence(iconError)}`}`
}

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

/** A /ledger:go while another of the same task, run with the arguments `given`, is under way in this session. */
export const goUnderWayMessage = (given: string): string =>
  `Another ${`/ledger:go ${given}`.trimEnd()} is under way in this session, so this run started nothing. Wait for the answer of that run.`

export const noDispatchOfferMessage = (target: string): string =>
  `This session offered no other machine for ${target}, so nothing was started. Run /ledger:go ${target} to pick one.`

export const offerChangedMessage = (target: string): string =>
  `The machine offered for ${target} changed after the operator picked one, so nothing was started. Run /ledger:go ${target} again and ask the operator where to start it.`

export const offeredTaskChangedMessage = (target: string): string =>
  `The offer for ${target} now starts another task for ${target} than the one the operator picked a machine for, so nothing was started. Run /ledger:go ${target} again and ask the operator where to start it.`

export const pickWithoutTaskMessage = (target: string, host: string): string =>
  `ledger dispatch pick picked ${host} for ${target} but named no task to start there, so nothing was started here or there.`

/** Why a model's own T3 launch of a child is refused when the parent run lets the model start it with /ledger:go `slug` --dispatch. */
export const launchMayStartMessage = (slug: string, host: string): string =>
  `Nothing was launched. Only code launches the T3 thread that starts ${slug} on ${host}, and the parent run lets you start it: run /ledger:go ${slug} --dispatch, which launches that thread itself.`

/**
 * Why a model's own T3 launch of the task this session offered `host` for is refused before the operator's pick.
 * `startHere` is the token the operator's "Start here" lets the model run, as the go offered it; none when the go offered
 * no "Start here", as for a child, whose session stays on its parent.
 */
export const launchAskMessage = (slug: string, host: string, startHere?: '--dispatch' | '--here'): string => {
  const options = startHere === undefined ? `"${startOnOption(host)} (Recommended)" and "Close"` : `"${startOnOption(host)} (Recommended)", "${START_HERE_OPTION}" and "Close"`
  const here = startHere === undefined ? '' : ` If "${START_HERE_OPTION}", run /ledger:go ${slug} ${startHere}.`
  return `Nothing was launched. Only code launches the T3 thread that starts ${slug}, once the operator picked its machine. Ask the operator with AskUserQuestion: "Start ${slug} on ${host}?", with the options ${options}. If the operator picks "${startOnOption(host)}", run /ledger:go ${slug} --dispatch.${here} If "Close", start nothing.`
}

/** Why a model's own T3 launch on a machine other than `host`, which the operator picked for `slug`, is refused. */
export const launchPickedElsewhereMessage = (slug: string, host: string): string =>
  `Nothing was launched. The operator picked ${host} for ${slug}, not the machine this launch names. Run /ledger:go ${slug} --dispatch, which launches ${slug} on ${host} itself.`

/** Why a model's own T3 launch of `slug` is refused when the operator's pick starts it in this session. */
export const launchPickedHereMessage = (slug: string): string =>
  `Nothing was launched. The operator's pick starts ${slug} in this session, not in a new T3 thread. Run /ledger:go ${slug} --here.`

/**
 * Why a model's own T3 launch on `host`, the machine the operator picked for `slug`, is refused: only code launches it, in the
 * project of `host`'s checkout of the repo, where a launch by hand names a project of its own choosing.
 */
export const launchPickedMessage = (slug: string, host: string): string =>
  `Nothing was launched. Only code launches the T3 thread that starts ${slug} on ${host}, in the project of ${host}'s checkout of its repo: a launch made by hand would start ${slug} in whatever project it names. The operator's pick of ${host} still stands: ask nothing, and pick no machine again. Run /ledger:go ${slug} --dispatch: it finds or sets up that project on ${host} first, then launches that thread itself.`

/**
 * Why a model's own T3 launch of /ledger:go `target` --here is refused when this session offered no machine for `target`.
 * A started task comes first: no go offers it, and a plain go would run `ledger go` of it in this session.
 */
export const launchUnpickedMessage = (target: string): string =>
  `Nothing was launched. Only code launches a T3 thread that runs /ledger:go ${target} --here, once the operator picked its machine, and this session offered no machine for ${target}. If ${target} was started already, tell the operator, and run nothing for it. Else, if ${target} is a child of a parent task, run /ledger:go <parent>; for any other task, run /ledger:go ${target} with no --dispatch or --here. Each one picks the machine, then starts the task itself or says what to do next, such as what to ask the operator.`

/**
 * The first line of the message that starts quick work in a new T3 thread, before the operator's request. The model there
 * would otherwise follow the rule to run /ledger:quick for quick work, which hands the work on again.
 */
const QUICK_WORK_LINE =
  'This is quick work with no task: do it here, in this thread, and make no task or ledger for it. Do not run /ledger:quick or start another thread for it.'

export const quickWorkMessage = (request: string): string => `${QUICK_WORK_LINE}\n${request}`

export const isQuickWork = (message: string): boolean => message.split(/\r?\n/, 1)[0]?.trimEnd() === QUICK_WORK_LINE

/** The title of a quick-work thread: the first line of the request, cut to a length a thread list shows. */
export const quickTitle = (request: string): string => {
  const first = request.split(/\r?\n/, 1)[0] ?? ''
  return first.length > 60 ? `${first.slice(0, 59).trimEnd()}…` : first
}

/**
 * Whether `asked` is the question QUICK_IN_T3 has the model ask about quick work on `host`: it says "quick work" and has
 * the option "Start on <host>". Another question that only says "quick work" leaves the offer for that one.
 */
export const isQuickQuestion = (asked: { question: string; options: readonly { label: string }[] }, host: string): boolean =>
  /quick work/i.test(asked.question) && asked.options.some(({ label }) => labelsOf(startOnOption(host)).includes(label))

export const quickStartedMessage = (host: string, thread: string): string =>
  `Started the quick work on ${host} in a new T3 thread: ${thread}. It has no task, and this session is unchanged.`

/** A launch of quick work on `host` that T3 gave no answer to, as when the call timed out: its thread may run all the same. */
export const quickUnansweredMessage = (host: string, error: string): string =>
  `T3 gave no answer to the launch of the quick work on ${host}. ${sentence(error)} A new T3 thread for it may have started there. Look for it in T3 before you start the quick work again.`

export const quickNotStartedMessage = (why: string): string =>
  `Could not start the quick work in a new T3 thread. ${sentence(why)} No new T3 thread was opened. Nothing was started.`

/** The field quick.md gets when the pick for quick work asks: the machine, and how many threads run there and here. */
export const QUICK_MACHINE_FIELD = 'quick-machine:'

export const quickMachineLine = (host: string, there: DispatchCandidate | undefined, here: DispatchCandidate | undefined): string =>
  `${QUICK_MACHINE_FIELD} ${host} (running threads: ${loadText(there)} there, ${loadText(here)} here)`

/** What T3 Code adds before quick.md when its arguments hold a `quick-machine:` line: the question, whose answer the hook acts on. */
export const QUICK_IN_T3 = `This session runs in T3 Code, which the ledger-t3 mod serves. The arguments below hold a \`quick-machine:\` line. It names the machine picked for this quick work, which may be this one, with how many threads run there and here, of how many each runs at full load: \`<machine> (running threads: <n> of <capacity> there, <n> of <capacity> here)\`. A \`reason:\` line, when there is one, says why the pick asks. Nothing was started.

Change no files, follow none of the steps below, and do not do the work in
this session. Ask the operator with AskUserQuestion: "Do the quick work on
<machine>?", with the running threads there and here, and the reason when
there is one. The hook takes an answer only to a question that says "quick
work" and has the option "${startOnOption('<machine>')}". Give two options, where
\`<machine>\` is the machine the line names:

1. "${startOnOption('<machine>')} (Recommended)", described as doing the work in a new
   T3 thread on that machine, with no task, while this session stays as it
   is.
2. "Close", described as starting nothing.

The hook acts on the answer itself. After "${startOnOption('<machine>')}", the answer
holds the link to the new thread: give it to the operator. Any other answer
starts nothing: say so, and stop. Do not launch a thread for the work
yourself: the hook refuses it.`

export const QUICK_LAUNCH_REFUSED =
  'Only /ledger:quick launches a T3 thread for quick work, on the machine its pick or the operator chose. Nothing was launched. Run /ledger:quick <request> instead.'

/** What a child task's session gets after `ledger task pr` in T3 Code: watch the PR from this thread until it merges. */
export const prWatchInstruction = (url: string): string => `This child task runs in T3 Code, so this thread watches its PR. Load watch_pull_request with ToolSearch. Call it for ${url} with until "merged", then end the turn. Do not poll.

When the watch wakes this session, load pull_request_read with ToolSearch and read the PR's checks, reviews and merge state. Then:
- Failed checks, a review that asks for changes, or a merge conflict: run \`ledger notes stage review fail --back build\`, fix it, and push. Then verify and review again. The watch stays on across pushes.
- Checks and review passed: ask the question \`ledger task gate merge\` prints. Merge only on the operator's answer.
- Merged by someone else: run \`ledger task done\`, then follow End of task.

Ask any question with AskUserQuestion as usual. It reaches the parent thread.`

/** /ledger:go of a parent with no child to start now and none running. */
export const nothingToStartMessage = (parent: string): string => `No child task of ${parent} can start now, and none runs. Nothing was started.`

export const parentRunFailedMessage = (parent: string, error: string): string => `Could not start the child tasks of ${parent}. ${sentence(error)} Nothing was started.`

/** Why `host`, this machine, has no T3 project for the repo `key`: no checkout of it there, and `why` no clone either. */
export const noProjectHere = (host: string, key: string, why: string): string => `T3 has no project on ${host} for ${key}, and ${why}`

export const noLocalProjectMessage = (task: DispatchTask, host: string, why: string): string =>
  `Could not start ${task.slug} on ${host}: T3 has no project there for ${task.key}, and ${sentence(why)} Nothing was started for it.`

export const launchNotRecordedMessage = (slug: string, parent: string, error: string): string =>
  `Could not record the launch of ${slug} in ${parent}. ${sentence(error)} The thread still runs it, but a /ledger:go ${parent} before ${slug} claims its task may launch it again.`

/** A thread of `target`, launched or found after T3 gave its launch no answer, whose record on the task's start failed. */
export const threadNotRecordedMessage = (target: string, error: string): string =>
  `Could not record that thread on the start of ${target}. ${sentence(error)} The thread still runs it, but another start of ${target} before it claims its task may launch it again.`

export const childPickFailedMessage = (target: string, error: string): string =>
  `Could not check which machine should start ${target}. ${sentence(error)} Nothing was started for it.`

export const notInBacklogMessage = (target: string): string => `ledger dispatch pick found no backlog task ${target}, so nothing was started for it.`

/** A child of a parent run that `ledger dispatch pick` picked no machine for, as `reason` says: a start of it under way, say. */
export const childNotPickedMessage = (target: string, reason: string): string => `${sentence(reason)} This run launched nothing for ${target}.`

/** An operator's --on for a task not in the backlog, which `ledger dispatch pick --move` found no machine to move to, as `why` says. */
export const notMovedMessage = (target: string, why: string): string => `${target} was not moved: ${sentence(why)} Nothing was started.`

/** An operator's --on `host` for a task not in the backlog, whose `ledger dispatch pick --move` failed with `error`. */
export const movePickFailedMessage = (target: string, host: string, error: string): string =>
  `Could not check the machines ${target} can move to. ${sentence(error)} Nothing was moved or started. Type /ledger:go ${target} --on ${host} to try again.`

/** An operator's --on `host` for a task that an earlier --on moved to `movedTo`, another machine. */
export const movedElsewhereMessage = (target: string, movedTo: string, host: string): string =>
  `${target} was moved to ${movedTo} already, so it cannot start on ${host}. Nothing was moved or started. Type /ledger:go ${target} --on ${movedTo} to start it there, or open a session on ${movedTo} and type /ledger:go ${target} there.`

const movedLine = (slug: string, host: string, { from, branch }: Moved): string => `Moved ${slug} from ${from} to ${host}: its branch ${branch} is pushed, and its ledger names ${host} as its host.`

/** For the session's own task, `ownTask`, why this session must stop work on it: its worktree here no longer gets the task's work. */
const stopLine = (slug: string, host: string, ownTask: boolean): string =>
  ownTask ? ` Stop work on ${slug} in this session: the task continues on ${host}, and its worktree here is stale. Do not edit or commit there.` : ''

/** How to start the task `slug` on `host` with no T3 thread from here. */
const byHand = (slug: string, host: string): string => `open a session on ${host} and type /ledger:go ${slug} there`

/**
 * What an operator's --on `host` did with the active task `slug`: moved it there now (`moved`), or found an earlier --on
 * had; then `started`, the text of the launch there, which T3 took or not as `launched` says. T3 can report a thread as
 * started that never runs, so the text names the start by hand that needs no thread from here. A move on a store with no
 * remote names `moved.localStore`, as `host` sees the move only if it shares this store. For the session's own task,
 * `ownTask`, it ends with why this session must stop work on it.
 */
export function movedOnMessage(target: string, slug: string, host: string, { started, launched, ownTask }: { started: string; launched: boolean; ownTask: boolean }, moved?: Moved): string {
  const move = moved === undefined ? `${slug} was moved to ${host} already, so it was not moved again.` : movedLine(slug, host, moved)
  const localStore = moved?.localStore === undefined ? '' : ` ${sentence(moved.localStore)}`
  const after = launched
    ? `T3 can accept a new thread and still not start it. If no T3 thread for ${slug} shows up on ${host}, ${byHand(slug, host)}.`
    : `${slug} stays moved to ${host}. Type /ledger:go ${target} --on ${host} to try a new T3 thread there again, or ${byHand(slug, host)}.`
  return `${move}${localStore} ${started} ${after}${stopLine(slug, host, ownTask)}`
}

/**
 * An operator's --on `host` that moved the active task `slug` there, but whose store sync failed, as `moved.unsynced`
 * says. A thread on `host` would not find the move, so none was started. A later --on starts one with no second move.
 */
export const movedUnsyncedMessage = (target: string, slug: string, host: string, moved: Moved & { unsynced: string }, ownTask: boolean): string =>
  `${movedLine(slug, host, moved)} The ledger store did not sync: ${sentence(moved.unsynced)} ${host} cannot see the move until the store syncs. No T3 thread was started on ${host}, as it would not find the move. Run ledger store sync on this machine. Then type /ledger:go ${target} --on ${host} to start ${slug} there: it does not move ${slug} again. Or, once the store has synced, ${byHand(slug, host)}.${stopLine(slug, host, ownTask)}`

/**
 * An operator's --on `host` whose `ledger task move` of the task `slug` gave no answer, as when it timed out: the move
 * may stand or not, and the same --on is right either way, as it moves the task only when no move stands.
 */
export const moveUnansweredMessage = (target: string, slug: string, host: string, error: string): string =>
  `ledger task move ${target} --to ${host} gave no answer: ${sentence(error)} The move may already stand: ledger show ${target} names ${host} as its host if it does. No T3 thread was started. Type /ledger:go ${target} --on ${host} again: it moves ${target} only if no move stands, then starts it there. Or, once ledger show ${slug} names ${host} as its host, ${byHand(slug, host)}.`

/**
 * What to do about a child of a parent run whose pick of `host` asks, after the other children of the run launched. With
 * no `askReason` the pick asks only because dispatch.auto is off, so the orchestrator starts the child itself, unless the
 * operator told it to ask; with one, the operator answers the question in this turn.
 */
export const childPickMessage = (
  task: DispatchTask,
  host: string,
  there: DispatchCandidate | undefined,
  here: DispatchCandidate | undefined,
  parent: string,
  askReason?: string,
): string => {
  const target = launchTarget(task)
  const ask = `Ask the operator with AskUserQuestion: "Start ${target} on ${host}? Running threads: ${loadText(there)} there, ${loadText(here)} here." The hook takes an answer only to a question that names ${target}. Give two options: "${startOnOption(host)} (Recommended)", described as starting ${task.slug} in a new T3 thread on ${host} that sends this thread its questions, and "Close", described as starting nothing for ${task.slug} now. If the operator picks "${startOnOption(host)}", or names another machine in the Other box, run /ledger:go ${target} --dispatch and give the reply's link: the hook starts ${task.slug} on the machine the operator picked. An answer that names this machine starts nothing for ${task.slug}, as this thread stays on ${parent}.`
  const then = `Once that launched ${task.slug}, run /ledger:go ${parent} again to start the children still waiting; do not wait for a retire.`
  if (askReason !== undefined) return `${task.slug} waits for the operator's pick of a machine. ${sentence(askReason)} Tell the operator this reason. ${ask} ${then}`
  return `${task.slug} needs a machine, and the pick is ${host}. Run /ledger:go ${target} --dispatch yourself, and give the reply's link. But if the operator told you to ask about machines, or named another machine for ${task.slug}, do not run it yet. ${ask} ${then}`
}

export const childStartFailedMessage = (target: string, error: string): string =>
  `Could not start ${target}. ${sentence(error)} Nothing was started for it.`

export const childPickLaterMessage = (task: DispatchTask, host: string, parent: string): string =>
  `${task.slug} also waits for the operator's pick of a machine, ${host}. Only one pick is asked at a time, so it is asked at the next /ledger:go ${parent}. Nothing was started for it.`

/** A child that a /ledger:go `given` of this session is starting, or deciding about, while the parent run reaches it. */
export const childUnderWayMessage = (target: string, given: string): string =>
  `Another /ledger:go ${given} is under way in this session, so this run started nothing for ${target}. The answer of that run says what became of it; if it started nothing, start ${target} again once it ends.`

/**
 * A child whose start is under way on `host`, as `ledger task reserve` found it when the parent run reached it: another
 * session's or machine's start, or, `own`, one of this parent run's.
 */
export const childStartingMessage = (target: string, host: string, own = false): string =>
  own
    ? `This parent run already launched ${target} on ${host}, and that launch has not claimed its task yet, so no second thread was launched for it.`
    : `Another start of ${target} is under way on ${host}, so this run launched no second thread for it. That start's own thread claims it.`

/** A child whose launch a parent of it notes within the hour, as `ledger task reserve` read it once the run reserved it. */
export const childLaunchNotedMessage = (target: string): string =>
  `${target} was launched in a thread of its own less than an hour ago, as its parent notes, and that thread has not claimed it yet, so this run launched no second thread for it.`

/** What the parent's agent does while its children run, each in a T3 thread that sends this thread its questions. */
const parentRunInstructions = (parent: string): string => `Each child thread sends its questions to this thread, not to the operator. A question arrives as a message that names the child task, its T3 thread and the question with its options. Do not start a child here. Launch a child thread only with /ledger:go ${parent}, or with /ledger:go <child> --dispatch when its \`child:\` line or the operator's pick of a machine says to: the hook refuses a launch whose message starts a task.

When a child asks:
- A question about a merge, about the machine to start a task on, or about a command that exited 6 goes to the operator, even when an option is marked "(Recommended)".
- Any other question with an option marked "(Recommended)": answer it with that option yourself. Call mcp__t3-code__t3_thread_send with the child's threadId, the environmentId when the message names one, mode "queue", and one line for each question the message asks: Answer to "<question>": <label>. Then log it with \`ledger notes note --task ${parent} "<child> asked: <question> Answered: <label>"\`.
- Any other question goes to the operator: ask it with AskUserQuestion, naming the child, with the child's options. Send the operator's answer to the child's thread the same way.
- When one message asks several questions and any of them goes to the operator, ask the operator first, then send every answer in one message.

When a retired child wakes this thread, run /ledger:go ${parent} again to start the children that can start then. Otherwise end your turn: a child's question or a retire wakes this thread.

Before you end a turn while a child task is open, run \`ledger task waiting ${parent} --save\`: this turn, and each turn after a child's question or retire has woken this thread. It prints one line for each open child and saves them as the next step of ${parent}, so that a new session shows them on resume. End your reply with every line it printed, one per line, as the reply's last lines. No hook posts these lines, as each T3 send starts a turn. When it prints nothing, no child is open: set the real next step of ${parent} with \`ledger notes next --task ${parent} "<one action>"\`.`

/** The field go.md gets for /ledger:go of a parent in T3 with children to start or running: the parent's slug. */
export const PARENT_RUN_FIELD = 'parent-run:'

/**
 * go.md's lines for /ledger:go of `parent` in T3: a `child:` line for each child it started or could not start, and the
 * children already running. An error from T3 or bin/ledger may span lines, and go.md reads one field a line.
 */
export const parentRunLines = (parent: string, lines: string[], running: string[]): string[] => [
  `${PARENT_RUN_FIELD} ${parent}`,
  ...lines.map(line => `child: ${line.replace(/\s*\n\s*/g, ' ')}`),
  ...(running.length === 0 ? [] : [`running: ${running.join(', ')}`]),
]

/** What T3 Code adds before go.md when its arguments hold a `parent-run:` line. */
export const parentRunInT3 = (parent: string): string => `This session runs in T3 Code, which the ledger-t3 mod serves. The arguments below hold a \`parent-run:\` line: /ledger:go ${parent} starts its child tasks, each in a T3 thread of its own. Each \`child:\` line says what became of one child task. When there is no \`child:\` line, no child task can start now. A \`running:\` line names the child tasks that were already running. This session stays on ${parent}: nothing was claimed here, and the session does not clear.

Follow none of go.md's steps further below. In your reply, say what became of each child task, as its \`child:\` line says, with the link of each new thread. When a \`child:\` line says to ask the operator with AskUserQuestion, ask now, and act on the answer as that line says. Then end your turn as the last rule below says. The rules below hold for the rest of this session.

${parentRunInstructions(parent)}`

/** The message to the parent's thread for the question box of child task `slug`, which runs in thread `thread` on `environment`. */
export const childQuestionMessage = (
  slug: string,
  thread: string,
  environment: string | undefined,
  questions: readonly { question: string; options: readonly { label: string; description?: string }[]; multiSelect?: boolean }[],
): string =>
  [
    `Child task ${slug} asks a question in T3 thread ${thread}${environment === undefined ? '' : `, environmentId ${environment}`}. It waits for the answer.`,
    ...questions.flatMap(({ question, options, multiSelect }) => [
      '',
      `${question}${multiSelect === true ? ' (pick one or more)' : ''}`,
      ...options.map(({ label, description }) => `- ${label}${description === undefined ? '' : `: ${description}`}`),
    ]),
  ].join('\n')

/** The deny of a child's question box whose question went to the parent's thread. */
export const askedParentMessage = (thread: string): string =>
  `This question went to the T3 thread ${thread} of the parent task, which answers it for the operator. Do not ask it again. End your turn now and wait: the parent's answer arrives as the next message in this thread.`

export const statusFailedMessage = (error: string): string => `Could not list the T3 threads. ${sentence(error)}`

/** The lines /ledger:help gains in T3 Code. */
export const HELP_IN_T3 = [
  '- `/ledger-t3:status` — In T3, list the threads on every machine linked in T3 that answers, with what needs you first: a question, a permission prompt, a failure or a thread gone quiet. Each thread shows its ledger task. It only reads, and changes nothing.',
  '- In T3, `/ledger:go <slug> --on <machine>` starts a backlog task in a new T3 thread on that machine, with no question. It also starts it on a machine that `ledger dispatch pick` leaves out because the operator disabled it, or for an away window, low disk or too little memory, and says so; it refuses a machine T3 cannot start it on.',
  '- In T3, `/ledger:deploy` also reloads the open Claude threads in T3, and `/ledger:deploy --machine <name>` starts the deploy on another machine linked in T3, where the operator approves it.',
].join('\n')

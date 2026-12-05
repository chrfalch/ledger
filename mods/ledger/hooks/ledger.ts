type Ref = { slug: string; main: string }

/** A task as `ledger list --json` and `ledger session --json` give it; only the fields the mod reads. */
export type ListedTask = {
  slug: string
  /** The session title of the task (D43): its slug. */
  title?: string
  main?: string
  status: string
  /** The linked worktree of an active task; a backlog task has none. */
  worktree?: string
  goal: string
  next: string
  current: { number: string; step: string; status: string } | null
  finished: boolean
  parent?: { slug: string; main?: string }
  parked?: { date: string; reason: string }
}

/** `<slug>`, or `<slug>@<main>` for a task in another repo than `here`: the form bin/ledger takes and the operator types. */
export const taskName = ({ slug, main }: Ref, here: string | undefined): string => (main === here ? slug : `${slug}@${main}`)

function stepLine({ current, finished, parked }: ListedTask): string | undefined {
  if (parked) return `**Parked:** ${parked.date} — ${parked.reason}`
  if (finished) return '**Now:** all plan steps done'
  return current ? `**Now:** step ${current.number} · ${current.step} — *${current.status}*` : undefined
}

/** The /ledger view of the ledgers a session works on. */
export function formatLedgers(ledgers: ListedTask[]): string {
  const count = ledgers.length === 1 ? '1 ledger' : `${ledgers.length} ledgers`
  const blocks = ledgers.map(ledger => {
    const fields = [ledger.goal && `**Goal:** ${ledger.goal}`, stepLine(ledger), ledger.next && `**Next:** ${ledger.next}`, ledger.parent && `**Parent:** ${ledger.parent.slug}`]
    return [`#### ${ledger.slug} · ${ledger.status}`, ...fields.filter(field => field).map(field => `- ${field}`)].join('\n')
  })
  return [`**Task ledgers** · ${count}`, ...blocks].join('\n\n')
}

const UNCHANGED = 'Nothing was written, and the session was not cleared.'

// bin/ledger errors may end without a period.
const sentence = (text: string): string => text.replace(/[.\s]*$/, '.')

export const noLedgerMessage = (cwd: string): string =>
  `No task ledger found for ${cwd}. ${UNCHANGED} Run this command from the task's worktree, or start a task with /ledger:task.`

export const removedFolderMessage = (folder: string): string =>
  `The session folder ${folder} no longer exists, so this session has no task ledger. ${UNCHANGED} Continue another task with /ledger:go <slug>, or run /ledger:close.`

export const lookupFailedMessage = (error: string): string => `Could not check this task's ledger. ${sentence(error)} ${UNCHANGED}`

export const startFailedMessage = (target: string, error: string): string => `Could not start task ${target}. ${sentence(error)} ${UNCHANGED}`

export const installFailedMessage = (target: string, error: string): string =>
  `Task ${target} started, but its packages did not install. ${sentence(error)} Its worktree and ledger are kept, and the session was not cleared. Fix the cause, then retry with /ledger:go ${target}.`

export const parkFailedMessage = (slug: string, error: string): string => `/ledger:park could not mark ${slug} parked: ${sentence(error)} The session was not cleared.`

export const GO_USAGE = 'Usage: /ledger:go <slug>. Run /ledger to see the slug of each task.'

export const PARK_USAGE =
  "Usage: /ledger:park [<slug>] <reason>. Without a slug it writes this task's ledger, parks it and clears the session. Run /ledger to see each slug."

export const PARENT_USAGE = 'Usage: /ledger:parent <slug> [add|remove <child>]. Run /ledger:all to see the slug of each task.'

export const ROOT_USAGE = 'Usage: /ledger:root [<minutes>|off|status]. With no argument it switches the override on for 30 minutes.'

export const GO_FROM_SUBAGENT = `Only the main session can switch tasks with /ledger:go. ${UNCHANGED}`

export const NEXT_FROM_SUBAGENT = `Only the main session can clear and continue with /ledger:next. ${UNCHANGED}`

export const LAUNCH_FROM_SUBAGENT =
  "Only the main session can launch a T3 thread that runs /ledger:go <slug> --here, as only it holds the operator's pick of the machine. Nothing was launched."

export function slugExpectedMessage(args: string): string {
  const slug = /^task: (.*)/.exec(args)?.[1] ?? '<slug>'
  return `/ledger:go takes a task slug, such as ${slug}, not the task: and ledger: lines it writes itself. ${UNCHANGED}`
}

/** A slug never holds whitespace, so a target with whitespace before any @ is a task description. */
export const isDescription = (target: string): boolean => /\s/.test(target.split('@')[0] ?? '')

/** A slug `ledger task new` accepts for a new task. */
export const isNewSlug = (target: string): boolean => /^[a-z0-9][a-z0-9-]*$/.test(target)

export const descriptionMessage = (description: string): string =>
  `/ledger:go takes a task slug, such as fix-login, not a description. To make a new task from a description, use /ledger:task ${sentence(description)} ${UNCHANGED}`

export const notCreatedMessage = (slug: string): string =>
  `/ledger:go did not create task ${slug}, so the session was not cleared. Run /ledger:task, or /ledger:go ${slug} again.`

export const notCheckedMessage = (slug: string, error: string): string =>
  `/ledger:go could not check whether task ${slug} was made: ${sentence(error)} The session was not cleared. Run /ledger:go ${slug} again.`

/** The `ledger go` arguments for a target as /ledger:go takes it: `<slug>`, or `<slug>@<path>` for the repo that holds <path>. */
export function goCommand(target: string): string[] {
  const at = target.indexOf('@')
  return at === -1 ? ['go', target] : ['go', target.slice(0, at), '--repo', target.slice(at + 1)]
}

const continues = (task: string) => `ends with /ledger:next, which clears the session and continues ${task}`

const armedTurn = {
  go: (slug: string) => `switches to task ${slug}`,
  next: (slug: string) => continues(`task ${slug}`),
  close: () => 'ends with /ledger:close, which clears the session',
  park: (slug: string) => `parks task ${slug} and clears the session`,
}

/** A switch this turn armed, or one still starting: a /ledger:next that has not yet read which task it continues. */
export type Switch = { mode: keyof typeof armedTurn; slug: string } | { mode: 'next' }

const notStarted = (armed: Switch, command: string): string =>
  `This turn already ${'slug' in armed ? armedTurn[armed.mode](armed.slug) : continues('this task')}, so ${command} was not started and nothing was written. A turn switches tasks only once`

export const oneSwitchPerTurnMessage = (armed: Switch, target: string): string =>
  `${notStarted(armed, `/ledger:go ${target}`)}: run /ledger:go ${target} after the session clears.`

export const nextAfterSwitchMessage = (armed: Switch): string => `${notStarted(armed, '/ledger:next')}.`

/** A session's claim on a task, as bin/ledger stores it: the session, when it claimed the task, and its last activity. */
export type Claim = { session: string; since: string; active: string }

const claimText = ({ session, since, active }: Claim): string => `session ${session} since ${since}, active ${active}`

/** The held option in a question box; a pick of it lets the model start /ledger:go <slug> --take-over once, for the held task. */
export const TAKE_OVER_OPTION = 'Take over'

/**
 * The option of a question about a command that exited 6. A question that offers it drops the clear a /ledger:go of a new
 * task armed, so nothing starts that task before the operator answers.
 */
export const FIXED_IT_OPTION = 'I fixed it'

export const TAKE_OVER_UNPICKED = `/ledger:go --take-over ends another session's claim, so the model may run it only right after the operator picks "${TAKE_OVER_OPTION}". Nothing was started. First ask the operator with AskUserQuestion, with the options "${TAKE_OVER_OPTION}", "Pick another task" and "Stop".`

/** The options of go.md's question for a `dispatch:` line; a pick lets the model start /ledger:go <slug> --dispatch or --here once. */
export const startOnOption = (host: string): string => `Start on ${host}`
export const START_HERE_OPTION = 'Start here'

export const DISPATCH_UNPICKED = `/ledger:go --dispatch and --here answer the operator's pick of the machine for a task, so the model may run one only right after the operator picks it, for that task. Nothing was started. First ask the operator with AskUserQuestion, with the options "Start on <machine> (Recommended)", "${START_HERE_OPTION}" and "Close".`

/** Beside a prompt in which another machine's T3 thread starts a task here; the model may run its /ledger:go --here this turn. */
export const relayedHereMessage = (slug: string): string =>
  `Another machine picked this machine for ${slug} and started this thread for it. Run /ledger:go ${slug} --here now with the Skill tool, before anything else.`

const busyText = (busy: number | null | undefined): string => (busy === null || busy === undefined ? 'unknown' : String(busy))

/** The `dispatch:` value: the picked machine, and how many threads run there and on this machine. */
export const dispatchLine = (host: string, there: number | null, here: number | null | undefined): string =>
  `${host} (running threads: ${busyText(there)} there, ${busyText(here)} here)`

export const launchedMessage = (slug: string, host: string, thread: string): string =>
  `Started ${slug} on ${host}: a new T3 thread there runs /ledger:go ${slug} --here: ${thread}. This session and its task are unchanged, and nothing was claimed here.`

export const launchFailedMessage = (slug: string, host: string, error: string): string =>
  `Could not start ${slug} on ${host}. ${sentence(error)} Nothing changed.`

export const noDispatchOfferMessage = (target: string): string =>
  `This session offered no other machine for ${target}, so nothing was started. Run /ledger:go ${target} to pick one.`

export const offerChangedMessage = (target: string): string =>
  `The machine offered for ${target} changed after the operator picked one, so nothing was started. Run /ledger:go ${target} again and ask the operator where to start it.`

export const launchUnpickedMessage = (slug: string): string =>
  `A thread that runs /ledger:go ${slug} --here starts ${slug} on its machine, and the operator did not pick that machine for ${slug}, or the machine offered for ${slug} changed after the pick. Nothing was launched. Run ledger dispatch pick for ${slug} again and ask the operator where to start it.`

const shellQuoted = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`

export function heldMessage(slug: string, { session, since, active }: Claim, bin: string, own: string): string {
  const ledger = shellQuoted(bin)
  return [
    `Task ${slug} is held by session ${session} since ${since}, last active ${active}. Do not start work on it.`,
    'Ask the operator what to do with AskUserQuestion, with three options:',
    `"${TAKE_OVER_OPTION}", which ends the other session's claim: then run \`${ledger} task claim ${shellQuoted(slug)} --take-over --session ${own}\` and continue the task;`,
    `"Pick another task": list this repo's tasks with \`${ledger} list\` and ask which one to continue;`,
    '"Stop": nothing changes.',
  ].join(' ')
}

export const claimFailedMessage = (slug: string, error: string): string => `Could not claim task ${slug} for this session. ${sentence(error)}`

export function claimNeedsOperatorMessage(slug: string, error: string, bin: string, own: string, from: string[] = []): string {
  const ledger = shellQuoted(bin)
  const takeOver = from.length > 0 ? ` ${from.join(' ')}` : ''
  return [
    `${claimFailedMessage(slug, error)} A person must act first, so do not start work on ${slug}, do not run the claim again on your own, and do not add --force, --revive or --take-over.`,
    'Put that error in your reply, and ask the operator what to do with AskUserQuestion, with three options, none marked "(Recommended)":',
    `"${FIXED_IT_OPTION}", which says the operator did what the error asks: then run \`${ledger} task claim ${shellQuoted(slug)} --session ${own}${takeOver}\` once, and continue the task when it succeeds;`,
    `"Pick another task": list this repo's tasks with \`${ledger} list\` and ask which one to continue;`,
    '"Stop": nothing changes.',
  ].join(' ')
}

export const touchStoppedMessage = (error: string): string =>
  `Could not mark the task claims of this session active. ${sentence(error)} A person must act first, so the session stops marking them, and they may expire. Once that is fixed, type go <slug> to claim the task again.`

/** What `ledger go` did, as go.md reads it. `parent` and `children` name tasks as the operator types them. */
export type GoFields = {
  isNew?: true
  /** Another session's live claim, which stopped `ledger go`. */
  held?: Claim
  /** Why `ledger go` stopped until a person acts, which go.md asks the operator about. */
  needsOperator?: string
  /** The /ledger:go that "I fixed it" runs again, when it is not the plain `/ledger:go <task>`. */
  retry?: string
  /** The other machine a backlog task was picked for, which go.md asks the operator about: dispatchLine. */
  dispatch?: string
  unparked?: { date: string; reason: string }
  parent?: string
  /** Each child task of the started task, with its status: `fix-login (active)`. */
  children?: string[]
  promoted?: string
  /** The tasks from the one the operator named down to the child task that was started. */
  picked?: string[]
  marked?: string
  warnings?: string[]
  /** The operator types `go <slug>` after the clear, as nothing sends it. */
  typed?: true
}

/** The line that tells go.md and next.md the operator types `go <slug>` after the clear. */
export const CONTINUE_TYPED = 'continue: typed'

/** The continue line and the instruction under it, so go.md and next.md cannot read the line as an example. */
export const continueTypedArgs = (slug: string): string =>
  [
    CONTINUE_TYPED,
    `This session runs in T3 and cannot restart by itself, so queue the next session now: call mcp__t3-code__t3_thread_list and take its currentThreadId; then, as the last tool call of this turn, call mcp__t3-code__t3_thread_send with that threadId, message exactly "go ${slug}", mode "queue" and freshContext true. If either tool is missing or a call fails, your last line tells the operator to type: go ${slug}`,
  ].join('\n')

/** The line that tells go.md, next.md and close.md a ledger command exited 6. One line, as each field is one line. */
export const needsOperatorLine = (error: string): string => `needs-operator: ${error.replace(/\s*\n\s*/g, ' ')}`

export const notQueuedMessage = (mode: 'next' | 'go', slug: string): string =>
  `/ledger:${mode} cleared the session, but no "go ${slug}" was queued in T3. Type: go ${slug}`

// One field per line, because a path can hold spaces. go.md reads this format. `ledger` names the session's own task as
// `ledger notes --task` takes it.
export function goArgs(target: string, ledger: string | undefined, { isNew, held, needsOperator, retry, dispatch, unparked, parent, children = [], promoted, picked, marked, warnings = [], typed }: GoFields): string {
  return [
    `task: ${target}`,
    `ledger: ${ledger ?? 'none'}`,
    ...(isNew ? ['new: yes'] : []),
    ...(held ? [`held: ${claimText(held)}`] : []),
    ...(needsOperator ? [needsOperatorLine(needsOperator)] : []),
    ...(retry ? [`retry: ${retry}`] : []),
    ...(dispatch ? [`dispatch: ${dispatch}`] : []),
    ...(unparked ? [`parked: ${unparked.date} — ${unparked.reason}`] : []),
    ...(parent ? [`parent: ${parent}`] : []),
    ...(children.length > 0 ? [`children: ${children.join(', ')}`] : []),
    ...(promoted ? [`promoted: ${promoted}`] : []),
    ...(picked ? [`picked: ${picked.join(' > ')}`] : []),
    ...(marked ? [`marked: ${marked}`] : []),
    ...warnings.map(warning => `warning: ${warning}`),
    ...(typed ? [continueTypedArgs(target)] : []),
  ].join('\n')
}

export const isGoArgs = (args: string): boolean => /^task: [^\n]*\nledger: /.test(args)

export const parkArgs = (slug: string, ledger: string, reason: string): string => [`task: ${slug}`, `ledger: ${ledger}`, `reason: ${reason}`].join('\n')

/** What /ledger:go did before the Skill call was denied, or the denial alone when it did nothing. */
export function goDeniedMessage(target: string, { promoted, unparked, marked }: GoFields, denial: string): string {
  const done = [
    ...(promoted ? [`Promoted backlog task ${target}: its branch, worktree and ledger are at ${promoted}.`] : []),
    ...(unparked ? [`Removed the parked marker from ${target}.`] : []),
    ...(marked ? [`Marked ${target} started in ${marked}.`] : []),
  ]
  if (done.length === 0) return denial
  return `${done.join(' ')} Then the Skill call was denied: ${sentence(denial)} The session was not cleared.`
}

type StartedElsewhere = { slug: string; main: string; worktree: string; promoted: boolean; chain: Ref[]; marked?: { ledger: string }; warnings: string[] }

/** `ledger go` started a task of another repo: one the operator named, or a child task it picked. The session cannot follow it. */
export function startedElsewhereMessage({ slug, main, worktree, promoted, chain, marked, warnings }: StartedElsewhere): string {
  const parent = chain.at(-2)?.slug
  const task = parent === undefined ? `Task ${slug} belongs` : `Picked child task ${slug} of ${parent}. It belongs`
  const where = promoted ? `so it was started there: its branch, worktree and ledger are at ${worktree}.` : `and its worktree is at ${worktree}.`
  return [
    `${task} to the repo at ${main}, ${where}`,
    ...(marked ? [`Marked ${slug} started in ${marked.ledger}.`] : []),
    ...warnings,
    `The session was not cleared and stays here, because a session cannot move to another repo. To continue in ${slug}, this session sends a subagent to work in ${worktree}, by its absolute path. The operator can also open a session there and type go ${slug}.`,
  ].join(' ')
}

/**
 * What `ledger task retire --dry-run` tells of a task's branch, and what stops the retire; unknown when the dry run failed or
 * the task has no worktree.
 */
export type BranchFacts = { merged: boolean; openPr?: number; blockedBy: string[] } | undefined

export function retireHint(slug: string, branch: BranchFacts): string {
  const finalize = `the question \`ledger task gate finalize ${slug}\` prints.`
  if (branch?.merged && branch.blockedBy.length > 0)
    return `Task ${slug} is finished and merged, but it cannot be retired yet: ${branch.blockedBy.join('; ')}. Run \`/ledger:retire ${slug} --dry-run\` to see the details; once that is cleared, ask ${finalize}`
  if (branch?.merged) return `Task ${slug} is finished and merged. Ask ${finalize}`
  if (branch?.openPr !== undefined) return `Task ${slug} is finished, and its PR #${branch.openPr} is still open. After it merges, ask ${finalize}`
  return `Task ${slug} is finished. Ask ${finalize}`
}

/** `parent` and `child` as the operator types them; `child` is undefined when none is left to start. */
export const nextChildHint = (parent: string, child: string | undefined): string =>
  child === undefined
    ? `Parent ${parent} has no child task left to start.`
    : `Parent ${parent} has a child task that has not started: ${child}. Start it with \`/ledger:go ${parent}\`.`

/** The clear-point option in a question box; a pick of it lets the model start /ledger:next once. */
export const CLEAR_POINT_OPTION = 'Save, clear and continue'

export const clearPointReminder = (tokens: number): string =>
  `The context has passed ${tokens.toLocaleString('en-US')} tokens. End this turn with the clear-point question, asked with AskUserQuestion. Its options: "${CLEAR_POINT_OPTION} (Recommended)", "Not now" and "Close".`

export function typedOnlyMessage(command: string, args: string): string {
  const typed = [`/${command}`, args.trim().replace(/\s+/g, ' ')].filter(part => part !== '').join(' ')
  if (command === 'ledger:next')
    return `/ledger:next runs only when the operator types it, or right after the operator picks "${CLEAR_POINT_OPTION}" in the clear-point question box. Ask the clear-point question, or ask the operator to type \`${typed}\`.`
  return `/${command} runs only when the operator types it. Ask the operator to type \`${typed}\`.`
}

export const SCAN_DROPPED = 'Ignored --scan: /ledger:all reads the ledgers of every known repo from the store each time.'

export const skillFailedMessage = (command: string, error: string): string => `/${command} failed: ${sentence(error)} Ask the operator to type it.`

export const HELP = [
  "- `/ledger` — Show the goal, current step and next step of each task ledger this session works on: its own, or in a main checkout those of every linked worktree. `/ledger <name>` shows those whose slug holds <name>.",
  '- `/ledger:task` — Add a separate task to the backlog: a ledger only, with no branch or worktree yet. `/ledger:go <slug>` starts it. With no current ledger, it starts the task at once and continues in this session. `--here` adds a ledger to this worktree instead. Labels you name, such as sdk-59, go on the task; `ledger notes label add|remove` changes them later.',
  "- `/ledger:update` — Write the latest results to this task's ledger. Without one, it points to `/ledger:task`.",
  "- `/ledger:next` — Write this task's ledger, clear the session, and continue from the next step. When every step is done, it first says how to retire the task. For a child task, it also names the next child task of its parent that has not started.",
  "- `/ledger:close` — Write this task's ledger, then clear the session.",
  "- `/ledger:go <slug>` — Write this task's ledger, clear the session, and continue in the task named <slug>. When no task has that name, the agent first makes it, with a goal written from the conversation. A backlog task first gets its branch and worktree, which works only from a session in its repository. A child task is marked started in its parent ledger. A parent task starts its first child task not yet started instead; a parent task in the backlog with none left stays there. A child task in another repository gets its worktree there, and the session stays here; so does a task named `<slug>@<path>`, of the repository that holds <path>. When every step of this task is done, it first says how to retire it.",
  "- `/ledger:park [<slug>] <reason>` — Mark a task parked. Without a slug it writes this task's ledger, parks it, then clears the session.",
  "- `/ledger:parent <slug>` — Show a parent task and each child's labels, status and next step; `--label <label>` shows only the children that carry it. `<slug> add <child>` and `<slug> remove <child>` change its children. `<slug>@<path>` names a task in the repository that holds <path>.",
  "- `/ledger:fleet <parent>` — In T3, work through the child tasks of a parent task: start each child task that can start in its own thread, up to `fleetParallel` in `~/.claude/ledger-settings.json` at a time (2 by default), on another machine when `ledger dispatch pick` picks one. Questions in those threads that have a recommended option are answered with it and logged in the parent ledger; the others come to you. The agent starts it when you ask for a fleet on a parent task, and again in the same thread each time a child task is retired.",
  "- `/ledger:worktrees` — Show each linked git worktree's size, last commit, dirty files, ledger and PR; `--label <label>` keeps those whose task carries it. `prune <name>` deletes the build folders of one worktree, and `prune --all` those of every linked worktree; `--dry-run` only lists them. `prune-orphans` deletes the Xcode build folders of worktrees that no longer exist. When every step of a task is done, the turn's end deletes the build folders of its worktree, once per finish.",
  "- `/ledger:retire [<slug>]` — Archive a task's ledger, remove its worktree, and delete its branch when all of its commits are merged. A backlog task of this repo has no worktree or branch: its ledger is archived, then deleted. `--dry-run` only shows what it would do. Uncommitted changes, unmerged work and active child tasks need `--force`. A child task is marked retired in its parent ledger, also in another repo.",
  "- `/ledger:archive [<term>]` — List this repo's archived ledgers, newest first; a term keeps those that contain it, `--all` lists every repo, and `--label <label>` keeps those that carry it.",
  "- `/ledger:deploy` — Deploy the latest main of the ledger repo on this machine, and reload the open Claude threads in T3. It deploys nothing when the main checkout has uncommitted changes, is on another branch, or has commits that origin lacks. `--machine <name>` starts the deploy on another machine linked in T3, where the operator approves it.",
  '- `/ledger:root [<minutes>|off|status]` — Switch off the hooks that refuse tool calls, such as a hand edit of the ledger store or a build folder elsewhere, for 30 minutes or for <minutes>, up to 240. Each call they would have refused goes ahead and is logged, and the next session start lists it. `off` switches them back on now, and `status` says how long is left. Only the operator can start it.',
  '- `/ledger:all` — Show every task ledger on this machine, from every repository: active, backlog and archived, each with its labels, parent and next step. `--label <label>`, repeatable, keeps the tasks that carry every label named.',
  '- `/ledger:help` — Show this list.',
].join('\n')

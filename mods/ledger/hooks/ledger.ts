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

export const goStartUnreadMessage = (target: string, error: string): string =>
  `Could not read back how the other plugins took /ledger:go ${target}. ${sentence(error)} One may already have started ${target} elsewhere, such as on another machine, so it was not started here, and the session was not cleared. Check where ${target} runs before you try again.`

export const installFailedMessage = (target: string, error: string): string =>
  `Task ${target} started, but its packages did not install. ${sentence(error)} Its worktree and ledger are kept, and the session was not cleared. Fix the cause, then retry with /ledger:go ${target}.`

export const parkFailedMessage = (slug: string, error: string): string => `/ledger:park could not mark ${slug} parked: ${sentence(error)} The session was not cleared.`

export const quickStartUnreadMessage = (error: string): string =>
  `Could not read back how the other plugins took /ledger:quick. ${sentence(error)} One may already have started it elsewhere, such as in a new session, so it was not done here. Check that before you ask again.`

export const GO_USAGE = 'Usage: /ledger:go <slug> [--new-thread]. Run /ledger to see the slug of each task.'

export const QUICK_USAGE = 'Usage: /ledger:quick <request>. It does a small change with no task.'

export const newThreadMixMessage = (word: string): string => `/ledger:go takes --new-thread or ${word}, not both: each picks where the task starts. ${UNCHANGED}`

export const PARK_USAGE =
  "Usage: /ledger:park [<slug>] <reason>. Without a slug it writes this task's ledger, parks it and clears the session. Run /ledger to see each slug."

export const PARENT_USAGE = 'Usage: /ledger:parent <slug> [add|remove <child>]. Run /ledger:all to see the slug of each task.'

export const ROOT_USAGE = 'Usage: /ledger:root [<minutes>|off|status]. With no argument it switches the override on for 30 minutes.'

export const GO_FROM_SUBAGENT = `Only the main session can switch tasks with /ledger:go. ${UNCHANGED}`

export const NEXT_FROM_SUBAGENT = `Only the main session can clear and continue with /ledger:next. ${UNCHANGED}`

export const QUICK_FROM_SUBAGENT = 'Only the main session can start quick work with /ledger:quick. Nothing was started.'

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

/** A start this session carries on: in `worktree`, or for a parent, which has none, as that parent's thread. */
export type CarriedOn = { slug: string; repo: string; worktree?: string; warning?: string }

/** Beside a go prompt this session carries on: the worktree to enter, or the parent whose thread this is now. */
export function carriedOnMessage({ slug, repo, worktree, warning }: CarriedOn): string {
  const line =
    worktree === undefined
      ? `This thread is the thread of the parent task ${slug}@${repo} now. Run its tree with /ledger:go ${slug}.`
      : `Task ${slug}@${repo} goes on in this session. Enter its worktree ${worktree} with EnterWorktree, unless the session is there already, then go on from the Next step of its ledger.`
  return warning === undefined ? line : `${line} ${sentence(warning)}`
}

/** A start that goes on in a T3 thread, not in this session: one it opened on `host`, or another start under way there. */
export type ThreadStart = { slug: string; repo: string; host: string } & ({ status: 'started'; thread: string } | { status: 'starting' })

/** A start that goes on in a T3 thread, as `ledger go` and `ledger task start` give it; this session is left as it was. */
export function threadStartMessage(start: ThreadStart): string {
  const task = `${start.slug}@${start.repo}`
  const there = start.status === 'started' ? `Started ${task} on ${start.host} in a new T3 thread, ${start.thread}: the work goes on there.` : `Another start of ${task} is under way on ${start.host}, so nothing new started.`
  return `${there} This session stays as it is and claimed nothing.`
}

export const notStartedMessage = (name: string, reason: string): string => `Task ${name} did not start. ${sentence(reason)} Do not start work on it.`

/** A go that only resumes, an agent's or a hand-over's, found nothing to resume: starting a task is the operator's call. */
export const notResumedMessage = (name: string, reason: string): string =>
  `Task ${name} did not resume. ${sentence(reason)} This go only resumes a task; a task starts when the operator asks for it. Do not start work on it.`

/** A start that asks which task or repo is meant; the model asks the operator and starts the answer itself. */
export function startAsksMessage(name: string, question: string, options: string[], bin: string): string {
  return [
    `Task ${name} did not start yet: ${question}`,
    `Ask the operator with AskUserQuestion, that question and these options, word for word: ${options.map(option => `"${option}"`).join(', ')}.`,
    `Start no work before the answer; then run \`${shellQuoted(bin)} task start <slug>@<repo>\` for the task the answer names.`,
  ].join(' ')
}

export const startNeedsOperatorMessage = (name: string, error: string): string =>
  `Could not start task ${name} here. ${sentence(error)} A person must act first, so do not start work on ${name}, and do not run the start again on your own. Put that error in your reply and ask the operator what to do; once it is fixed, the operator sends the same prompt again.`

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
  unparked?: { date: string; reason: string }
  parent?: string
  /** Each child task of the started task, with its status: `fix-login (active)`. */
  children?: string[]
  promoted?: string
  /** The tasks from the one the operator named down to the child task that was started. */
  picked?: string[]
  marked?: string
  warnings?: string[]
  /** Nothing clears the session or sends `go <slug>`: unless another mod starts the new session, the operator runs /clear, then types it. */
  typed?: true
}

/** The line that tells go.md and next.md that nothing clears the session or sends `go <slug>` by itself. */
export const CONTINUE_TYPED = 'continue: typed'

/**
 * The continue line and the instruction under it, so go.md and next.md cannot read the line as an example. Another mod may
 * put an instruction of its own in place of that one, such as one that starts the new session, and matches it by its text.
 */
export const continueTypedArgs = (slug: string): string =>
  [CONTINUE_TYPED, `Nothing starts the new session by itself, so your last line tells the operator to run /clear, then type: go ${slug}`].join('\n')

/** The line that tells go.md, next.md and close.md a ledger command exited 6. One line, as each field is one line. */
export const needsOperatorLine = (error: string): string => `needs-operator: ${error.replace(/\s*\n\s*/g, ' ')}`

export const notClearedMessage = (mode: 'next' | 'go', slug: string): string =>
  `/ledger:${mode} did not clear the session. If no new session starts by itself, run /clear, then type: go ${slug}`

// One field per line, because a path can hold spaces. go.md reads this format. `ledger` names the session's own task as
// `ledger notes --task` takes it.
export function goArgs(target: string, ledger: string | undefined, { isNew, held, needsOperator, retry, unparked, parent, children = [], promoted, picked, marked, warnings = [], typed }: GoFields): string {
  return [
    `task: ${target}`,
    `ledger: ${ledger ?? 'none'}`,
    ...(isNew ? ['new: yes'] : []),
    ...(held ? [`held: ${claimText(held)}`] : []),
    ...(needsOperator ? [needsOperatorLine(needsOperator)] : []),
    ...(retry ? [`retry: ${retry}`] : []),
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

/** For a finished child task: its parent, not the child, starts the parent's next child. `parent` as the operator types it. */
export const handBackHint = (child: string, parent: string): string => `${child} is a child task of ${parent}: control goes back to ${parent}, which starts its next child.`

/** The clear-point option in a question box; a pick of it lets the model start /ledger:next once. */
export const CLEAR_POINT_OPTION = 'Save, clear and continue'

export const clearPointReminder = (tokens: number): string =>
  `The context has passed ${tokens.toLocaleString('en-US')} tokens. End your reply with one plain line that says so and that the operator can type \`/ledger:next\` to save, clear and continue.`

/** The advice a tool result carries when the context passes the clear point in the middle of a turn. */
export const midTurnClearPointReminder = (tokens: number): string =>
  `The context has passed ${tokens.toLocaleString('en-US')} tokens. Finish the step you are on, then end your turn. Make the last line of your reply one plain line that says the session has passed ${tokens.toLocaleString('en-US')} tokens and that the operator can type \`/ledger:next\` to save, clear and continue.`

export function typedOnlyMessage(command: string, args: string): string {
  const typed = [`/${command}`, args.trim().replace(/\s+/g, ' ')].filter(part => part !== '').join(' ')
  if (command === 'ledger:next')
    return `Ask the operator to type \`${typed}\`. /ledger:next runs only when the operator types it, or right after the operator picks "${CLEAR_POINT_OPTION}" in a clear-point question box.`
  return `/${command} runs only when the operator types it. Ask the operator to type \`${typed}\`.`
}

export const SCAN_DROPPED = 'Ignored --scan: /ledger:all reads the ledgers of every known repo from the store each time.'

export const skillFailedMessage = (command: string, error: string): string => `/${command} failed: ${sentence(error)} Ask the operator to type it.`

export const HELP = [
  "- `/ledger` — Show the goal, current step and next step of each task ledger this session works on: its own, or in a main checkout those of every linked worktree. `/ledger <name>` shows those whose slug holds <name>.",
  '- `/ledger:task` — Add a separate task to the backlog: a ledger only, with no branch or worktree yet. It never starts the task: `/ledger:go <slug>` starts it. `--start` starts it in a new session, with `/ledger:go <slug> --new-thread`. `--here` adds a ledger to this worktree instead. Labels you name, such as sdk-59, go on the task; `ledger notes label add|remove` changes them later.',
  "- `/ledger:update` — Write the latest results to this task's ledger. Without one, it points to `/ledger:task`.",
  "- `/ledger:next` — Write this task's ledger, clear the session, and continue from the next step. When every step is done, it first says how to retire the task. For a child task, it hands control back to its parent and names no other child task.",
  "- `/ledger:close` — Write this task's ledger, then clear the session.",
  "- `/ledger:go <slug>` — Write this task's ledger, clear the session, and continue in the task named <slug>. When no task has that name, the agent first makes it, with a goal written from the conversation. A backlog task first gets its branch and worktree, which works only from a session in its repository. A child task is marked started in its parent ledger. A parent task starts its first child task not yet started instead; a parent task in the backlog with none left stays there. A child task in another repository gets its worktree there, and the session stays here; so does a task named `<slug>@<path>`, of the repository that holds <path>. When every step of this task is done, it first says how to retire it. `--new-thread` lets another plugin start the task in a new session, on the machine best suited to it; without one, the switch goes on here.",
  '- `/ledger:quick <request>` — Do a small change with no task. Another plugin may start it in a new session, and then shows where; without one, this session does it.',
  "- `/ledger:park [<slug>] <reason>` — Mark a task parked. Without a slug it writes this task's ledger, parks it, then clears the session.",
  "- `/ledger:parent <slug>` — Show a parent task and each child's labels, status and next step; `--label <label>` shows only the children that carry it. `<slug> add <child>` and `<slug> remove <child>` change its children. `<slug>@<path>` names a task in the repository that holds <path>.",
  "- `/ledger:worktrees` — Show each linked git worktree's size, last commit, dirty files, ledger and PR; `--label <label>` keeps those whose task carries it. `prune <name>` deletes the build folders of one worktree, and `prune --all` those of every linked worktree; `--dry-run` only lists them. `prune-orphans` deletes the Xcode build folders of worktrees that no longer exist. When every step of a task is done, the turn's end deletes the build folders of its worktree, once per finish.",
  "- `/ledger:retire [<slug>]` — Archive a task's ledger, remove its worktree, and delete its branch when all of its commits are merged. A backlog task of this repo has no worktree or branch: its ledger is archived, then deleted. `--dry-run` only shows what it would do. Uncommitted changes, unmerged work and active child tasks need `--force`. A child task is marked retired in its parent ledger, also in another repo.",
  "- `/ledger:archive [<term>]` — List this repo's archived ledgers, newest first; a term keeps those that contain it, `--all` lists every repo, and `--label <label>` keeps those that carry it.",
  "- `/ledger:deploy` — Deploy the latest main of the ledger repo on this machine, and say which open Claude Code sessions need `/reload-plugins`. It deploys nothing when the main checkout has uncommitted changes, is on another branch, or has commits that origin lacks.",
  '- `/ledger:root [<minutes>|off|status]` — Switch off the hooks that refuse tool calls, such as a hand edit of the ledger store or a build folder elsewhere, for 30 minutes or for <minutes>, up to 240. Each call they would have refused goes ahead and is logged, and the next session start lists it. `off` switches them back on now, and `status` says how long is left. Only the operator can start it.',
  '- `/ledger:all` — Show every task ledger on this machine, from every repository: active, backlog and archived, each with its labels, parent and next step. `--label <label>`, repeatable, keeps the tasks that carry every label named.',
  '- `/ledger:help` — Show this list.',
].join('\n')

/** The form of a send id, SEND_ID of tools/ledger/mailbox.ts: no other id makes a receipt, so a typed line cannot spoil a real one. */
export const SEND_ID = 'send-[0-9a-f]{20}'

const MAILBOX_LINE = new RegExp(`(?:^|\\n)#mailbox:(${SEND_ID})$`)

/** The id of the `#mailbox:<id>` line that ends the text of a mailbox send (LLP 0004, "Sends"); `undefined` for any other text. */
export const mailboxReceipt = (text: string): string | undefined => MAILBOX_LINE.exec(text.trimEnd())?.[1]

export const secondDeliveryMessage = (id: string): string => `Ledger dropped a second delivery of mailbox message ${id}.`

/** The form of a move id, MOVE_ID of tools/ledger/mailbox.ts. */
export const MOVE_ID = 'move-[0-9a-f]{20}'

/** A slug a stored ledger may carry, READABLE_SLUG of tools/ledger/format.ts. */
export const READABLE_SLUG = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/

const KEY_HOST = /^(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d+)?$/

/** A repo key as the store takes one, isRepoKeyShape of tools/ledger/format.ts: so the CLI never reads a key of a move line as a relative path. */
export function isRepoKeyShape(key: string): boolean {
  const [host, ...folders] = key.split('/')
  return folders.length > 0 && !key.includes('\\') && (host === '' || KEY_HOST.test(host)) && folders.every(folder => folder !== '' && folder !== '.' && folder !== '..')
}

/** The fields of `ledger task move --request --json` for a move that the model is told of. */
export type MovedByRequest = { to: string; request: { state: 'moved' | 'unsynced'; published: string } }

/** What `ledger task move --request` did, for the model in the thread that got the move line. */
export const movedMessage = (name: string, id: string, { to, request: { state, published } }: MovedByRequest): string =>
  [
    `Ledger moved ${name} to ${to} in code, for the move request ${id} that another machine sent.`,
    ...(state === 'unsynced' ? [`The ledger store did not sync, so ${to} sees the move only once it does: run ledger store sync.`] : []),
    ...(published === 'pushed'
      ? []
      : published === 'kept'
        ? ['Its outcome could not be pushed now, so it waits in the store clone for the next sync.']
        : [`Its outcome is not on the remote (${published}), so the machine that asked may report the move as unknown.`]),
    `Do not run ledger task move yourself, and do no more work on ${name} here: it belongs to ${to} now.`,
  ].join('\n')

/** For a refusal ledger wrote as the request's result, so the machine that asked gets it. */
export const notMovedMessage = (name: string, id: string, said: string): string =>
  `Ledger ran the move request ${id} in code, and ${name} was not moved. The refusal goes back to the machine that asked:\n${said}\nDo not run ledger task move yourself.`

/** For every other end of the run, as a timeout: the task may have moved, and no outcome may reach the machine that asked. */
export const unknownMoveMessage = (name: string, id: string, said: string): string =>
  `Ledger ran the move request ${id} in code, and its outcome is unknown: ${name} may have moved or may still be here, and the machine that asked may get no clear answer. What ledger said:\n${said}\nDo not run ledger task move yourself. Tell the operator.`

// A copy of the shell reading in the ledger mod's hooks/register.ts, which a mod cannot import: keep the two alike.

/**
 * The simple commands of a shell script, each as its words with the quotes taken off. A command ends at ;, &, |, (, ), a
 * backquote or a newline outside quotes. A comment, the body of a here-document, the values of an array assignment
 * name=( … ), and a redirect's target and file descriptor number, as in 2>/dev/null or 2>&1, belong to no command. Text in
 * double quotes stays one word, with any command substitution in it.
 */
function shellCommands(script: string): string[][] {
  const commands: string[][] = [[]]
  const bodies: { end: string; tabs: boolean }[] = []
  let word: string | undefined
  let delimiter: { tabs: boolean } | undefined
  let inArray = false
  let redirectTarget = false
  const endWord = (): void => {
    if (word === undefined) return
    if (delimiter !== undefined) bodies.push({ end: word, tabs: delimiter.tabs })
    else if (redirectTarget) redirectTarget = false
    else if (!inArray) commands[commands.length - 1].push(word)
    word = undefined
    delimiter = undefined
  }
  const endCommand = (): void => {
    endWord()
    delimiter = undefined
    redirectTarget = false
    if (commands[commands.length - 1].length > 0) commands.push([])
  }
  /** Where the line after the here-document bodies that start at `at` begins. */
  const afterBodies = (at: number): number => {
    for (const { end, tabs } of bodies.splice(0)) {
      while (at < script.length) {
        const newline = script.indexOf('\n', at)
        const stop = newline === -1 ? script.length : newline
        const line = script.slice(at, stop)
        at = stop + 1
        if ((tabs ? line.replace(/^\t+/, '') : line) === end) break
      }
    }
    return at
  }
  let at = 0
  while (at < script.length) {
    const char = script[at]
    if (char === "'") {
      const close = script.indexOf("'", at + 1)
      const stop = close === -1 ? script.length : close
      word = (word ?? '') + script.slice(at + 1, stop)
      at = stop + 1
    } else if (char === '"') {
      let text = ''
      for (at += 1; at < script.length && script[at] !== '"'; at += 1) {
        if (script[at] === '\\') at += 1
        text += script[at] ?? ''
      }
      word = (word ?? '') + text
      at += 1
    } else if (char === '\\') {
      if (script[at + 1] !== '\n') word = (word ?? '') + (script[at + 1] ?? '')
      at += 2
    } else if (char === '#' && word === undefined) {
      const newline = script.indexOf('\n', at)
      at = newline === -1 ? script.length : newline
    } else if (char === '(' && word !== undefined && ARRAY_ASSIGNMENT.test(word)) {
      endWord()
      inArray = true
      at += 1
    } else if (inArray && ' \t\n)'.includes(char)) {
      endWord()
      if (char === ')') inArray = false
      at += 1
    } else if (char === '\n') {
      endCommand()
      at = afterBodies(at + 1)
    } else if (char === '&' && (script[at + 1] === '>' || '<>'.includes(script[at - 1] ?? ''))) {
      // A redirect such as 2>&1, >&2 or &> file, not the end of a command.
      endWord()
      at += 1
    } else if (';&|()`'.includes(char)) {
      endCommand()
      at += 1
    } else if (script.startsWith('<<<', at)) {
      endWord()
      at += 3
    } else if (script.startsWith('<<', at)) {
      endWord()
      delimiter = { tabs: script[at + 2] === '-' }
      at += delimiter.tabs ? 3 : 2
    } else if ('<>'.includes(char)) {
      if (word !== undefined && /^\d+$/.test(word)) word = undefined
      endWord()
      redirectTarget = true
      at += 1
    } else if (' \t'.includes(char)) {
      endWord()
      at += 1
    } else {
      word = (word ?? '') + char
      at += 1
    }
  }
  endCommand()
  return commands.filter(words => words.length > 0)
}

/** Words after which a command still starts: reserved words of the shell, and the builtin `command`. */
const BEFORE_COMMAND = new Set(['!', '{', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'command'])

const ASSIGNMENT = /^[A-Za-z_]\w*=/

const ARRAY_ASSIGNMENT = /^[A-Za-z_]\w*\+?=$/

/** The words of a simple command from the program on, past its variable assignments and the reserved words before it. */
function programWords(words: readonly string[]): readonly string[] {
  const start = words.findIndex(word => !ASSIGNMENT.test(word) && !BEFORE_COMMAND.has(word))
  return start === -1 ? [] : words.slice(start)
}

const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

const CLAIMS = new Set(['go', 'arrive', 'start', 'claim'])

/** Whether a command's words run `ledger go`, or `ledger task go`, `arrive`, `start` or `claim`, by any path to bin/ledger: each may claim a task. */
export function isLedgerClaim(words: readonly string[]): boolean {
  const [program = '', group, verb = ''] = programWords(words)
  return basename(program) === 'ledger' && (group === 'go' || (group === 'task' && CLAIMS.has(verb)))
}

/** Whether a command's words, as a shell or `$.process.run` gives them, run `ledger task retire` or `abandon` by any path to bin/ledger, and no dry run. */
export function isLedgerRetire(words: readonly string[]): boolean {
  const [program = '', group, verb] = programWords(words)
  return basename(program) === 'ledger' && group === 'task' && (verb === 'retire' || verb === 'abandon') && !words.includes('--dry-run')
}

/**
 * Whether a script is one real `ledger task retire` or `abandon`, after any `cd`. Anything else on the line could print
 * a settle-thread line of its own, or hide the retire's exit status, so it settles nothing.
 */
export function runsLedgerRetire(command: string): boolean {
  const commands = shellCommands(command).filter(words => words.length > 0 && words[0] !== 'cd')
  return commands.length === 1 && isLedgerRetire(commands[0] ?? [])
}

/** A task a ledger command names: the one with `slug`, or else the own task of `folder`, where the command runs. */
export type NamedTask = { folder: string; slug?: string }

const ENDS_TASK = new Set(['retire', 'abandon', 'park'])

/** The folder a `cd` from `from` to `to` moves into; undefined for one only the shell can tell, as `cd`, `cd -` or `cd ~`. */
export function cdTarget(from: string, to: string | undefined): string | undefined {
  if (to === undefined || /^[-~]|\$/.test(to)) return undefined
  const parts: string[] = []
  for (const part of (to.startsWith('/') ? to : `${from}/${to}`).split('/')) {
    if (part === '..') parts.pop()
    else if (part !== '' && part !== '.') parts.push(part)
  }
  return `/${parts.join('/')}`
}

/**
 * Of a command's words that run `ledger task retire`, `abandon` or `park` with no dry run, the task they name, as `<slug>`
 * or `<slug>@<path>`, or '' for none; undefined for any other command, and for a retire by --repo, which ends only a
 * backlog task, one no thread waits on.
 */
function endedName(words: readonly string[]): string | undefined {
  const [program = '', group, verb = '', ...rest] = programWords(words)
  if (basename(program) !== 'ledger' || group !== 'task' || !ENDS_TASK.has(verb) || rest.includes('--dry-run')) return undefined
  if (rest.some(word => word === '--repo' || word.startsWith('--repo='))) return undefined
  return rest.find((word, at) => !word.startsWith('-') && rest[at - 1] !== '--reason') ?? ''
}

/** The task a command's words end, run in `folder`; undefined unless they run `ledger task retire`, `abandon` or `park`, and no dry run. */
export function endedTask(words: readonly string[], folder: string): NamedTask | undefined {
  const named = endedName(words)
  if (named === undefined || named === '') return named === undefined ? undefined : { folder }
  // park names a task of another repo as <slug>@<path>.
  const at = named.indexOf('@')
  const repo = at === -1 ? folder : cdTarget(folder, named.slice(at + 1))
  return repo === undefined ? undefined : { folder: repo, slug: at === -1 ? named : named.slice(0, at) }
}

/**
 * The tasks a script run in `cwd` ends, in order: one for each `ledger task retire`, `abandon` or `park` of its commands,
 * in the folder the `cd`s before it lead to. Those after a `cd` only the shell can follow are left out.
 */
export function endedByScript(command: string, cwd: string): NamedTask[] {
  const ended: NamedTask[] = []
  let folder: string | undefined = cwd
  for (const words of shellCommands(command)) {
    if (words[0] === 'cd') folder = folder === undefined ? undefined : cdTarget(folder, words[1])
    else {
      const task = folder === undefined ? undefined : endedTask(words, folder)
      if (task !== undefined) ended.push(task)
    }
  }
  return ended
}

/** Whether a script is one `ledger task pr`, by any path to bin/ledger, after any `cd`, so that its output is the command's own. */
export function runsLedgerTaskPr(command: string): boolean {
  const commands = shellCommands(command).filter(words => words[0] !== 'cd')
  if (commands.length !== 1) return false
  const [program = '', group, verb] = programWords(commands[0] ?? [])
  return basename(program) === 'ledger' && group === 'task' && verb === 'pr'
}

/** Whether a simple command runs `ledger dispatch pick`, by any path to bin/ledger. */
function isDispatchPick(words: readonly string[]): boolean {
  const [program = '', group, verb] = programWords(words)
  return basename(program) === 'ledger' && group === 'dispatch' && verb === 'pick'
}

/** Whether any command of a script runs `ledger dispatch pick`. */
export const runsDispatchPick = (command: string): boolean => shellCommands(command).some(isDispatchPick)

/**
 * Whether a script may run `t3 thread start` or `t3 thread send`. The raw text is matched, not the parsed commands, so
 * that a wrapper such as `sh -c`, `env`, `xargs`, `eval` or `npx` cannot hide the t3 call.
 */
export const runsT3ThreadMessage = (command: string): boolean => /\bt3(?:\s+-\S+)*\s+thread(?:\s+-\S+)*\s+(?:start|send)\b/.test(command)

/**
 * The options of `t3` and of `t3 thread start` and `send` whose value is the next word, as t3 0.1.15's help lists them, so
 * that a title is not read as a message. An option this set lacks only adds its value to the operands that are checked.
 */
const T3_VALUE_OPTIONS = new Set(['--base-dir', '--title', '--provider', '--model', '--worktree', '--branch', '--log-level', '--completions'])

const HELP_OPTIONS = new Set(['--help', '-h'])

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'eval'])

/**
 * The operands after `thread start|send` in words from `t3` on, any of which may be the message, as an option t3 takes a
 * value for may shift it; null for each that cannot be read here: `-` for stdin, or one with an expansion, which a
 * variable, a command substitution or a heredoc in one gives, and for a call with no message. Undefined when the words
 * are no such call, or only ask for help.
 */
function t3Operands(words: readonly string[]): (string | null)[] | undefined {
  const operands: string[] = []
  let optionsEnded = false
  for (let at = 1; at < words.length; at += 1) {
    const word = words[at] ?? ''
    if (optionsEnded || !word.startsWith('-') || word === '-') operands.push(word)
    else if (word === '--') optionsEnded = true
    else if (HELP_OPTIONS.has(word)) return undefined
    else if (T3_VALUE_OPTIONS.has(word)) at += 1
  }
  const verb = operands.findIndex((word, at) => operands[at - 1] === 'thread' && (word === 'start' || word === 'send'))
  if (verb === -1) return undefined
  const after = operands.slice(verb + 1)
  return [...after.map(operand => (operand === '-' || /[$`]/.test(operand) ? null : operand)), ...(after.length < 2 ? [null] : [])]
}

/**
 * The operands that may be the message of each `t3 thread start` or `send` a script runs, by any path to t3, after a
 * wrapper such as `env`, `npx` or `xargs`, or in the script of `sh -c` or `eval`; null for one that cannot be read here.
 */
export function t3ThreadMessages(command: string): (string | null)[] {
  return shellCommands(command).flatMap(words => {
    const t3 = words.findIndex(word => basename(word) === 't3')
    const operands = t3 === -1 ? undefined : t3Operands(words.slice(t3))
    if (operands !== undefined) return operands
    return words.some(word => SHELLS.has(basename(word))) ? words.filter(runsT3ThreadMessage).flatMap(t3ThreadMessages) : []
  })
}

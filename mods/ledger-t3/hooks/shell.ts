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

/** The task of a script that is one `ledger dispatch pick` after any `cd`, as fleet.md runs it; undefined for any other script. */
export function dispatchPickSlug(command: string): string | undefined {
  const commands = shellCommands(command).filter(words => words[0] !== 'cd')
  if (commands.length !== 1 || !isDispatchPick(commands[0] ?? [])) return undefined
  const [, , , ...rest] = programWords(commands[0] ?? [])
  return rest.find((word, index) => !word.startsWith('-') && rest[index - 1] !== '--repo')
}

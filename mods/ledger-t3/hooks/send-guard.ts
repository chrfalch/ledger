// LLP 0004, "Who the operator is": a start command or a mailbox line is sent only by ledger code, never by the model.

import { holdsStartId } from './dispatch'
import { runsT3ThreadMessage, t3ThreadMessages } from './shell'
import { isRecord } from './t3'

/** The note T3 Code puts before a message an agent sent: one `[T3 Code: …]` line and one blank line (LLP 0004, "T3's note"). */
const T3_NOTE = /^\[T3 Code: [^\r\n]*\]\r?\n[ \t]*\r?\n/

const TASK = String.raw`[A-Za-z0-9_][A-Za-z0-9._-]*(?:@\S+)?`

/**
 * A line that starts a task where it arrives: any /ledger:go; /ledger:task with --start; `go <slug>[@<key>]` with a
 * #start:, #wake: or #move: marker; or `move <slug>[@<key>]` with a #move: marker.
 */
const START_COMMANDS = [
  /^\/ledger:go(?:\s|$)/,
  /^\/ledger:task(?:\s.*)?\s--start(?:[\s=]|$)/,
  new RegExp(String.raw`^go\s+${TASK}\s+#(?:start|wake|move):`),
  new RegExp(String.raw`^move\s+${TASK}\s+#move:`),
]

const MAILBOX_LINE = /^[ \t]*#mailbox:\S*[ \t]*$/m

/** Whether `message`'s first line, after at most one T3 note, is a start command. */
function opensWithStartCommand(message: string): boolean {
  const first = message.replace(T3_NOTE, '').trimStart().split(/\r?\n/, 1)[0]?.trimEnd() ?? ''
  return START_COMMANDS.some(command => command.test(first))
}

const sendsStartOrMailboxLine = (message: string): boolean => opensWithStartCommand(message) || MAILBOX_LINE.test(message)

/** Whether a T3 send or launch of `message` carries a start: it opens with a start command, or holds a #start: id or a #mailbox: line. */
export const carriesStart = (message: unknown): boolean => typeof message === 'string' && (holdsStartId(message) || sendsStartOrMailboxLine(message))

/** The `key` field of each item of a tool's list argument, such as each thread's `prompt` of create_threads. */
export const fieldOfEach = (list: unknown, key: string): unknown[] =>
  Array.isArray(list) ? list.map((item: unknown) => (isRecord(item) ? item[key] : undefined)) : []

/**
 * Whether a script that sends a T3 message may carry a start. A message from a heredoc, a pipe or a variable is no word
 * that a parse can read, so a message the parse cannot read counts, as does any #start: id or #mailbox: line in the script.
 * The raw match finds a t3 call a wrapper hides; the parse finds one behind an option with a value.
 */
export function scriptCarriesStart(command: string): boolean {
  const messages = t3ThreadMessages(command)
  if (!runsT3ThreadMessage(command) && messages.length === 0) return false
  return /#(?:start|mailbox):/.test(command) || messages.some(message => message === null || sendsStartOrMailboxLine(message))
}

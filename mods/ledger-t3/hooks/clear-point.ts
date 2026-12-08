import type { EngineInterface } from 'claude-code'

import { CLEAR_POINT_OPTION, labelsOf, parentPickedClearMessage } from './instructions'

type Ask = { thread: string; question: string; sessionId: string }
type Questions = readonly { question: string; options: readonly { label: string }[] }[]

/**
 * The clear-point question of session `sessionId` that went to the parent's thread, and the session the parent's pick of
 * the clear point approved /ledger:next for. Held in memory, not in state, so that ending one can never fail; a reload of
 * the module drops both, which approves nothing.
 */
let asked: Ask | undefined
let picked: string | undefined

/** The first line T3 Code puts on a message the agent in another thread sent; the model cannot write it. */
const RELAYED_FROM = /^\[T3 Code: the agent in T3 thread "([^"]+)" sent this message, not the user\.\]$/

const clearPointQuestion = (questions: Questions): string | undefined =>
  questions.find(({ options }) => options.some(({ label }) => labelsOf(CLEAR_POINT_OPTION).includes(label)))?.question

/**
 * Whether `text` is a message from the agent in T3 thread `thread`, its relay line first, whose one answer to `question`
 * picks the clear point, in the form the parent's instructions give it: Answer to "<question>": <label>.
 */
function relaysClearPick(text: string, { thread, question }: Ask): boolean {
  const [first = '', ...rest] = text.split(/\r?\n/)
  if (RELAYED_FROM.exec(first.trimEnd())?.[1] !== thread) return false
  const prefix = `Answer to "${question}": `
  const [answer, ...more] = rest.map(line => line.trim()).filter(line => line.startsWith(prefix))
  return answer !== undefined && more.length === 0 && labelsOf(CLEAR_POINT_OPTION).includes(answer.slice(prefix.length))
}

export function endClearAsked(): void {
  asked = undefined
}

export async function noteClearAsked($: EngineInterface, parent: string, questions: Questions): Promise<void> {
  const question = clearPointQuestion(questions)
  if (question === undefined) return
  try {
    asked = { thread: parent, question, sessionId: await $.session.id() }
  } catch {
    // The question went to the parent already, so a failed note must not make the hook show the box here as well.
  }
}

/**
 * The line for the model when `text`, a prompt of this session, is the noted thread's answer that picks the clear point,
 * which then approves /ledger:next once. Every prompt ends the note and the pick before it.
 */
export async function takeRelayedClear($: EngineInterface, text: string): Promise<string | undefined> {
  const ask = asked
  asked = undefined
  picked = undefined
  if (ask === undefined || ask.sessionId !== (await $.session.id()) || !relaysClearPick(text, ask)) return undefined
  picked = ask.sessionId
  return parentPickedClearMessage(ask.thread)
}

/** Uses up the relayed pick; the session it approved /ledger:next for, if any. */
export function takeClearPicked(): string | undefined {
  const session = picked
  picked = undefined
  return session
}

export function dropClearPicked(): void {
  picked = undefined
}

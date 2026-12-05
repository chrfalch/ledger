import type { EngineInterface } from 'claude-code'

/** Renames the calling T3 Code thread, whose title /rename leaves as it was; false outside T3 or on a failure. */
export async function renameT3Thread($: EngineInterface, title: string): Promise<boolean> {
  try {
    const { isError } = await $.mcp.call('t3-code', 't3_thread_update', { action: 'rename', title })
    return !isError
  } catch {
    return false
  }
}

/**
 * Settles the T3 Code thread `threadId`, which T3 does at the end of the thread's turn when it is the calling one; false
 * outside T3 or on a failure.
 */
export async function settleT3Thread($: EngineInterface, threadId: string): Promise<boolean> {
  try {
    const { isError } = await $.mcp.call('t3-code', 't3_thread_organize', { action: 'settle', threadId })
    return !isError
  } catch {
    return false
  }
}

function jsonText(content: unknown): unknown {
  const first: unknown = Array.isArray(content) ? content[0] : undefined
  if (typeof first !== 'object' || first === null || !('text' in first) || typeof first.text !== 'string') return undefined
  try {
    return JSON.parse(first.text)
  } catch {
    return undefined
  }
}

/** The id of the calling T3 Code thread, from t3_thread_list; undefined outside T3, outside a thread, or on a failure. */
export async function currentT3ThreadId($: EngineInterface): Promise<string | undefined> {
  try {
    const listed: { isError?: boolean; structuredContent?: unknown; content?: unknown } = await $.mcp.call('t3-code', 't3_thread_list', { limit: 1 })
    // A client may drop structuredContent; T3 also sends the same result as a JSON text block.
    const list = listed.structuredContent ?? jsonText(listed.content)
    const thread = !listed.isError && typeof list === 'object' && list !== null && 'currentThreadId' in list ? list.currentThreadId : undefined
    return typeof thread === 'string' ? thread : undefined
  } catch {
    return undefined
  }
}

/** Takes the settle off the calling T3 Code thread, so a task started in it after a retire keeps it active; false outside T3 or on a failure. */
export async function unsettleT3Thread($: EngineInterface): Promise<boolean> {
  try {
    const { isError } = await $.mcp.call('t3-code', 't3_thread_organize', { action: 'unsettle' })
    return !isError
  } catch {
    return false
  }
}

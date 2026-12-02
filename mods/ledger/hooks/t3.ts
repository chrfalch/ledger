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

/** Takes the settle off the calling T3 Code thread, so a task started in it after a retire keeps it active; false outside T3 or on a failure. */
export async function unsettleT3Thread($: EngineInterface): Promise<boolean> {
  try {
    const { isError } = await $.mcp.call('t3-code', 't3_thread_organize', { action: 'unsettle' })
    return !isError
  } catch {
    return false
  }
}

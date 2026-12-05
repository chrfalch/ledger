import type { EngineInterface, PluginState } from 'claude-code'

export type DispatchPick = NonNullable<PluginState['ledger-t3']['dispatchOffer']>['pick']

export const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** A `--json` answer of bin/ledger: the fields of `{"ok":true,...}`, or the error of `{"ok":false,...}`. */
export type Answer<T> = ({ ok: true } & T) | { ok: false; error: string }

const parentFolder = (folder: string): string => folder.slice(0, folder.lastIndexOf('/')) || '/'

/**
 * The session folder, or the nearest folder above it when it is gone, as after a retire from inside the worktree: a
 * process cannot start in a folder that does not exist. The same as runFolder in the ledger mod's cli.ts.
 */
async function runFolder($: EngineInterface, cwd: string): Promise<string> {
  for (let folder = cwd; ; folder = parentFolder(folder)) {
    if (await $.fs.stat(folder).then(() => true, () => false)) return folder
    if (folder === '/') return cwd
  }
}

/** Runs `ledger <args> --json` with bin/ledger, which sits beside the mods, in the session folder. */
export async function ledgerJson<T>($: EngineInterface, args: string[]): Promise<Answer<T>> {
  try {
    const { stdout } = await $.process.run([`${$.plugin.root}/../../bin/ledger`, ...args, '--json'], { cwd: await runFolder($, await $.session.cwd()) })
    const answer: unknown = JSON.parse(stdout)
    if (typeof answer !== 'object' || answer === null || !('ok' in answer)) return { ok: false, error: `bin/ledger ${args[0]} printed no JSON object.` }
    return answer.ok === true ? (answer as Answer<T>) : { ok: false, error: 'error' in answer ? String(answer.error) : 'unknown error' }
  } catch (error) {
    return { ok: false, error: message(error) }
  }
}

/** `ledger dispatch pick --json`: no pick for a task not in the backlog; else the machine, and each candidate's running threads. */
export type Picked =
  | { pick: null }
  | { pick: DispatchPick | { host: string; here: true }; ask: boolean; candidates: { host: string; here: boolean; busy: number | null }[] }

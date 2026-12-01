import { statfsSync } from 'node:fs';
import { runEnv } from './run-io.js';

const GB = 1e9;

/** Below this much free space, the session start and each prompt warn; LEDGER_DISK_WARN_GB sets another. */
const DISK_WARN_GB = 20;

/** The free space in bytes under which to warn: LEDGER_DISK_WARN_GB in GB when that is a number of 0 or more, else 20 GB. */
export function diskWarnBytes(env: NodeJS.ProcessEnv = runEnv()): number {
  const value = env.LEDGER_DISK_WARN_GB?.trim() ?? '';
  const gb = value === '' ? Number.NaN : Number(value);
  return (Number.isFinite(gb) && gb >= 0 ? gb : DISK_WARN_GB) * GB;
}

/** The bytes a user may still write on the disk that holds `folder`; undefined when it cannot be read. */
export function freeBytes(folder: string): number | undefined {
  try {
    const { bavail, bsize } = statfsSync(folder);
    return bavail * bsize;
  } catch {
    return undefined;
  }
}

/**
 * One line that warns of low disk space, or undefined while `freeBytes` is at or above `thresholdBytes`. It sizes no
 * worktree, as du of a large one takes seconds; `ledger worktrees` does that.
 */
export function diskWarning({ freeBytes: free, thresholdBytes }: { freeBytes: number; thresholdBytes: number }): string | undefined {
  if (free >= thresholdBytes) return undefined;
  return [
    `Low disk space: ${(free / GB).toFixed(1)} GB free, under the ${thresholdBytes / GB} GB warning level.`,
    '`ledger worktrees` lists the worktrees by size.',
    'To free space: `ledger worktrees shed <name>` for a worktree whose PR waits, `ledger worktrees prune --all` for build folders, `/ledger:retire <slug>` for a finished task.',
  ].join(' ');
}

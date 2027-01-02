import { statfsSync } from 'node:fs';
import { runEnv } from './run-io.js';

const GB = 1e9;

/** By default the session start and each prompt warn below this share of the disk; LEDGER_DISK_WARN_GB sets a level in GB instead. */
const DISK_WARN_SHARE = 0.1;

/** The free space in bytes under which to warn; `ofDisk` when it is the default share of the disk rather than LEDGER_DISK_WARN_GB. */
export type WarnLevel = { bytes: number; ofDisk?: true };

/** LEDGER_DISK_WARN_GB in GB when that is a number of 0 or more, else 10% of `totalBytes`. */
export function diskWarnLevel(totalBytes: number, env: NodeJS.ProcessEnv = runEnv()): WarnLevel {
  const value = env.LEDGER_DISK_WARN_GB?.trim() ?? '';
  const gb = value === '' ? Number.NaN : Number(value);
  return Number.isFinite(gb) && gb >= 0 ? { bytes: gb * GB } : { bytes: totalBytes * DISK_WARN_SHARE, ofDisk: true };
}

/** The bytes a user may still write, and the size, of the disk that holds `folder`; undefined when it cannot be read. */
export function diskSpace(folder: string): { freeBytes: number; totalBytes: number } | undefined {
  try {
    const { bavail, blocks, bsize } = statfsSync(folder);
    return { freeBytes: bavail * bsize, totalBytes: blocks * bsize };
  } catch {
    return undefined;
  }
}

/** The bytes a user may still write on the disk that holds `folder`; undefined when it cannot be read. */
export const freeBytes = (folder: string): number | undefined => diskSpace(folder)?.freeBytes;

/**
 * One line that warns of low disk space, or undefined while `freeBytes` is at or above the level. It sizes no
 * worktree, as du of a large one takes seconds; `ledger worktrees` does that.
 */
export function diskWarning({ freeBytes: free, level }: { freeBytes: number; level: WarnLevel }): string | undefined {
  if (free >= level.bytes) return undefined;
  const named = level.ofDisk ? `${(level.bytes / GB).toFixed(1)} GB warning level, ${DISK_WARN_SHARE * 100}% of the disk` : `${level.bytes / GB} GB warning level`;
  return [
    `Low disk space: ${(free / GB).toFixed(1)} GB free, under the ${named}.`,
    '`ledger worktrees` lists the worktrees by size.',
    'To free space: `ledger worktrees shed <name>` for a worktree whose PR waits, `ledger worktrees prune --all` for build folders, `ledger task retire <slug>` for a finished v1 task.',
  ].join(' ');
}

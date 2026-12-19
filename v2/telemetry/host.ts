import { statfs } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { pilotSampler } from './index.js';

// Probe the actual checkout volume. Slot ceilings are operator policy,
// never inferred from core count or subscription percentages.
export async function hostObservation(id: string, maxRuns: number, directory: string, measure = pilotSampler()) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !Number.isSafeInteger(maxRuns) || maxRuns < 1 || !directory)
    throw Error('Expected machine ID, slot ceiling and worktree location');
  const lastSeen = Date.now();
  const [sample, disk] = await Promise.all([measure(), statfs(directory).catch(() => null)]);
  const bytes = disk && disk.bavail * disk.bsize;
  return { id, lastSeen, maxRuns, ...sample, freeBytes: bytes !== null && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 5) throw Error();
    console.log(JSON.stringify(await hostObservation(process.argv[2], Number(process.argv[3]), process.argv[4])));
  } catch {
    console.error('Cannot sample host. Expected MACHINE MAX_RUNS WORKTREE_DIRECTORY');
    process.exitCode = 1;
  }
}

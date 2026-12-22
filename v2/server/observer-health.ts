import { lstatSync, readFileSync } from 'node:fs';

// A host-wide budget is shared by every space. Never expose the raw file,
// which may grow additional worker-only fields.
export function observerHealth(inboxFile?: string) {
  if (!inboxFile) return null;
  try {
    const path = inboxFile + '.observer.json';
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 4096) return null;
    const { at, mode, status, requestsHour, budgetHour, nextAt } = JSON.parse(readFileSync(path, 'utf8'));
    const now = Date.now();
    if (mode !== 'batch' || !['healthy', 'limited', 'error'].includes(status) ||
        ![at, requestsHour, budgetHour, nextAt].every(n => Number.isSafeInteger(n) && n >= 0) ||
        at > now || nextAt > 8.64e15) return null;
    return { at, mode, status: now - at > 180_000 ? 'stale' : status, requestsHour, budgetHour, nextAt };
  } catch { return null; }
}

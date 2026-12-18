import { validPreferences, type Preferences } from '../core/preferences.js';

export function readRoute() {
  const [space, query] = location.hash.slice(1).split('?');
  return { space, task: new URLSearchParams(query).get('task') ?? undefined };
}

// Only the opaque viewer key lives in browser storage. It separates views
// within this trusted single-user installation and grants no permissions.
const viewer = (() => {
  const key = 'ledger.v2.viewer';
  const id = crypto.randomUUID().replaceAll('-', '');
  try {
    const saved = localStorage.getItem(key);
    if (saved && /^[a-f0-9]{32}$/.test(saved)) return saved;
    localStorage.setItem(key, id);
  } catch { /* Keep this page usable without persistent browser storage. */ }
  return id;
})();
const headers = { 'X-Ledger-Viewer': viewer, 'X-Ledger-Fixture': '1', 'Content-Type': 'application/json' };
const path = (space: string) => '/api/preferences/' + encodeURIComponent(space);
const writes = new Map<string, Promise<void>>();

export async function loadPreferences(space: string): Promise<Preferences | null | undefined> {
  try {
    await writes.get(space);
    const response = await fetch(path(space), { headers, cache: 'no-store', signal: AbortSignal.timeout(4000) });
    if (!response.ok) return;
    const value = await response.json();
    if (value === null || validPreferences(value)) return value;
  } catch { /* Don't overwrite saved settings when restoration fails. */ }
}

// Preserve write order within a tab. Camera reports are debounced by Zoom.
export function savePreferences(space: string, preferences: Preferences) {
  // Layout tuples contain ASCII IDs and numbers. Oversized boards can still
  // arrange locally and save the other preferences within the HTTP limit.
  const serialized = JSON.stringify(preferences);
  const body = serialized.length <= 512 * 1024 ? serialized :
    JSON.stringify({ ...preferences, filterLayout: undefined });
  const write = (writes.get(space) ?? Promise.resolve()).then(async () => {
    const result = await fetch(path(space), { method: 'POST', keepalive: body.length <= 64 * 1024, headers, body, signal: AbortSignal.timeout(4000) });
    if (!result.ok) throw Error('Could not save canvas preferences');
  }).catch(() => { console.warn('Could not save canvas preferences'); });
  writes.set(space, write);
  void write.then(() => { if (writes.get(space) === write) writes.delete(space); });
}

import { validPreferences, type Preferences } from '../core/preferences.js';

export function readRoute() {
  const [space, query] = location.hash.slice(1).split('?');
  const params = new URLSearchParams(query);
  const requests = params.getAll('approval');
  // A malformed or duplicated approval must never fall back to a normal task link.
  const approval = !requests.length ? undefined :
    requests.length === 1 && params.getAll('task').length === 1 && /^[a-f0-9]{64}$/.test(requests[0]) ? requests[0] : 'invalid';
  // A workflow link never shares an address with a task.
  const workflows = params.getAll('workflow');
  const workflow = !workflows.length ? undefined :
    workflows.length === 1 && !params.has('task') && /^[a-f0-9]{64}$/.test(workflows[0]) ? workflows[0] : 'invalid';
  return { space, task: params.get('task') ?? undefined, approval, workflow };
}

const freshId = () => crypto.randomUUID().replaceAll('-', '');

// A duplicate tab inherits sessionStorage. Only the document holding the
// corresponding lock can reuse its address. Without locks use a fresh ID.
export const canvasSession = new Promise<string>(resolve => {
  const key = 'ledger.v2.canvas';
  const fresh = freshId();
  if (!navigator.locks) return resolve(fresh);
  let saved: string | null = null;
  try { saved = sessionStorage.getItem(key); } catch { /* Storage disabled. */ }
  function claim(id: string) {
    void navigator.locks.request('ledger.canvas.' + id, { ifAvailable: true }, lock => {
      if (!lock) return claim(freshId());
      try { sessionStorage.setItem(key, id); } catch { /* Page lifetime only. */ }
      resolve(id);
      // Browser releases the lock on document destruction, including reload.
      return new Promise<void>(() => {});
    }).catch(() => resolve(fresh));
  }
  claim(saved && /^[a-f0-9]{32}$/.test(saved) ? saved : fresh);
});

const headers = (viewer: string) => ({ 'X-Ledger-Viewer': viewer, 'X-Ledger-Fixture': '1', 'Content-Type': 'application/json' });
const path = (space: string) => '/api/preferences/' + encodeURIComponent(space);
const writes = new Map<string, Promise<void>>();

export async function loadPreferences(space: string): Promise<Preferences | null | undefined> {
  try {
    await writes.get(space);
    const read = async (viewer: string) => {
      const response = await fetch(path(space), { headers: headers(viewer), cache: 'no-store', signal: AbortSignal.timeout(4000) });
      if (!response.ok) return;
      const value = await response.json();
      if (value === null || validPreferences(value)) return value;
    };
    const own = await read(await canvasSession);
    if (own !== null) return own;
    // Import pre-addressing defaults, never write back to the shared viewer.
    let legacy: string | null = null;
    try { legacy = localStorage.getItem('ledger.v2.viewer'); } catch { /* No legacy settings. */ }
    return legacy && /^[a-f0-9]{32}$/.test(legacy) ? read(legacy) : null;
  } catch { /* Don't overwrite saved settings when restoration fails. */ }
}

// Preserve write order within a tab. Camera reports are debounced by Camera.
export function savePreferences(space: string, preferences: Preferences) {
  // Discard obsolete board coordinates on the next normal preference save.
  const { filterLayout, camera, flow, ...current } = preferences;
  const body = JSON.stringify(current);
  const write = (writes.get(space) ?? Promise.resolve()).then(async () => {
    const result = await fetch(path(space), { method: 'POST', keepalive: body.length <= 64 * 1024, headers: headers(await canvasSession), body, signal: AbortSignal.timeout(4000) });
    if (!result.ok) throw Error('Could not save canvas preferences');
  }).catch(() => { console.warn('Could not save canvas preferences'); });
  writes.set(space, write);
  void write.then(() => { if (writes.get(space) === write) writes.delete(space); });
}

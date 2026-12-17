import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { SpaceView } from '../core/planning.js';

// Latest cue only. Keep it separate from planning history and view revisions.
export function signal(file: string, view: SpaceView, action: 'highlight' | 'focus', id: string) {
  if (!view.entries.some(e => e.item.id === id)) throw Error('Unknown item in space');
  const cue = { space: view.space.id, action, id, nonce: randomUUID(), at: Date.now() };
  const tmp = file + '.' + cue.nonce;
  writeFileSync(tmp, JSON.stringify(cue), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
  return cue;
}

export function attentionHeader(file: string, view: SpaceView) {
  try {
    const { space, action, id, nonce, at } = JSON.parse(readFileSync(file, 'utf8'));
    const age = Date.now() - at;
    if (space === view.space.id && (action === 'highlight' || action === 'focus') &&
        typeof nonce === 'string' && /^[a-f0-9-]{36}$/.test(nonce) && age >= 0 && age < 10000 &&
        view.entries.some(e => e.item.id === id)) return JSON.stringify({ action, id, nonce });
  } catch { /* Missing or malformed cues must never prevent reading a space. */ }
}

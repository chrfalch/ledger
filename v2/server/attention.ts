import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Space, SpaceView } from '../core/planning.js';

function writeCue<T extends { nonce: string }>(file: string, cue: T) {
  const tmp = file + '.' + cue.nonce;
  writeFileSync(tmp, JSON.stringify(cue), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
  return cue;
}

// Latest cue only. Keep it separate from planning history and view revisions.
export function signal(file: string, view: SpaceView, action: 'highlight' | 'focus', id: string) {
  if (!view.entries.some(e => e.item.id === id)) throw Error('Unknown item in space');
  return writeCue(file, { space: view.space.id, action, id, nonce: randomUUID(), at: Date.now() });
}

export function signalSpace(file: string, space: Space) {
  return writeCue(file, { space: space.id, action: 'open' as const, nonce: randomUUID(), at: Date.now() });
}

export function attentionHeader(file: string, view: SpaceView, spaces?: readonly Space[]) {
  try {
    const { space, action, id, nonce, at } = JSON.parse(readFileSync(file, 'utf8'));
    const age = Date.now() - at;
    if (typeof nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(nonce) || !(age >= 0 && age < 10000)) return;
    if (action === 'open' && typeof space === 'string' && space !== view.space.id &&
        spaces?.some(s => s.id === space)) return JSON.stringify({ action, space, nonce });
    if (space === view.space.id && (action === 'highlight' || action === 'focus') &&
        view.entries.some(e => e.item.id === id)) return JSON.stringify({ action, id, nonce });
  } catch { /* Missing or malformed cues must never prevent reading a space. */ }
}

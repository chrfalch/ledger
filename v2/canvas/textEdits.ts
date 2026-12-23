import { useSyncExternalStore } from 'react';
import type { Item } from '../core/planning.js';
import { loadItem, Rejected, saveField, uuid } from './api.js';
import { keep, recover } from './drafts.js';
import { createSaveQueue, type Edit } from './saveQueue.js';

// Edits outlive the panel that started them. Closing a task must not lose text
// or hide a failure.
const listeners = new Set<() => void>();
const readers = new Set<(item: Item) => void>();
let stored = true;

export const textEdits = createSaveQueue({
  save: saveField,
  load: loadItem,
  refused: error => error instanceof Rejected,
  newId: uuid,
  changed(edits) {
    const open = edits.filter(edit => edit.status === 'conflict' || textEdits.unsaved().includes(edit));
    stored = keep('text', open.length ? open : undefined);
    listeners.forEach(listener => listener());
  },
  saved: item => readers.forEach(reader => reader(item)),
});

export const useEdits = () => useSyncExternalStore(listener => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}, textEdits.edits);
export const textIsKept = () => stored;

export function onTextSaved(reader: (item: Item) => void) {
  readers.add(reader);
  return () => { readers.delete(reader); };
}

const restore = () => recover<Edit[]>('text', textEdits.restore);
void restore();
// A tab that was just reloaded or closed can hold its text for another moment.
setTimeout(restore, 3000);
document.addEventListener('visibilitychange', () => { if (document.hidden) textEdits.flush(); });
window.addEventListener('pagehide', textEdits.flush);
window.addEventListener('online', textEdits.flush);
window.addEventListener('beforeunload', event => {
  if (!stored && textEdits.unsaved().length) event.preventDefault();
});

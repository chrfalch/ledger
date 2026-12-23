import { useSyncExternalStore } from 'react';
import type { ImageReceipt } from '../core/images.js';
import { sendImage, uuid } from './api.js';

// Uploads outlive the sheet that started them. Closing a task must not cancel
// them or hide a failure. One runs at a time, which keeps the chosen order.
export type Upload = {
  id: string; space: string; item: string; file: File; url: string;
  // `held` waits for a new item to exist.
  status: 'held' | 'waiting' | 'sending' | 'failed';
  progress: number; error?: string; final?: boolean;
};

let uploads: readonly Upload[] = [];
let finished: readonly ImageReceipt[] = [];
let sending: { id: string; stop: AbortController } | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const changed = () => listeners.forEach(listener => listener());
export const useUploads = () => useSyncExternalStore(subscribe, () => uploads);
/** Saved in this tab. The next canvas read may not include them yet. */
export const useFinished = () => useSyncExternalStore(subscribe, () => finished);

export function record(image: ImageReceipt) {
  finished = [...finished.filter(i => i.id !== image.id), image];
  changed();
}
export function forget(drop: (image: ImageReceipt) => boolean) {
  const next = finished.filter(image => !drop(image));
  if (next.length === finished.length) return;
  finished = next;
  changed();
}

function patch(id: string, change: Partial<Upload>) {
  uploads = uploads.map(upload => upload.id === id ? { ...upload, ...change } : upload);
  changed();
}

export function addFiles(space: string, item: string, files: File[], held = false) {
  uploads = [...uploads, ...files.map((file): Upload => {
    // The host decides from the bytes. This only spares sending a film.
    const wrong = !!file.type && !file.type.startsWith('image/');
    return { id: uuid(), space, item, file, url: URL.createObjectURL(file), progress: 0,
      ...(wrong ? { status: 'failed', final: true, error: 'Not an image' } : { status: held ? 'held' : 'waiting' }) };
  })];
  changed();
  void next();
}

/** Start images chosen before their item existed. False when there are none. */
export function releaseImages(item: string, space: string) {
  const held = uploads.some(upload => upload.item === item && upload.status === 'held');
  uploads = uploads.map(upload => upload.item === item && upload.status === 'held' ? { ...upload, space, status: 'waiting' } : upload);
  changed();
  void next();
  return held;
}

export function retry(id: string) {
  patch(id, { status: 'waiting', error: undefined, progress: 0 });
  void next();
}

export function discard(drop: (upload: Upload) => boolean) {
  for (const upload of uploads.filter(drop)) {
    if (sending?.id === upload.id) sending.stop.abort();
    URL.revokeObjectURL(upload.url);
  }
  uploads = uploads.filter(upload => !drop(upload));
  changed();
}

async function next() {
  if (sending) return;
  const upload = uploads.find(u => u.status === 'waiting');
  if (!upload) return;
  const { id, space, item, file } = upload;
  sending = { id, stop: new AbortController() };
  patch(id, { status: 'sending' });
  try {
    const image = await sendImage(space, item, file, id, progress => patch(id, { progress }), sending.stop.signal);
    record(image);
    discard(u => u.id === id);
  } catch (error) {
    patch(id, { status: 'failed', error: (error as Error).message, final: (error as Error).message.startsWith('Unsupported image') });
  } finally {
    sending = undefined;
    void next();
  }
}

window.addEventListener('beforeunload', event => {
  if (uploads.some(upload => upload.status !== 'failed')) event.preventDefault();
});

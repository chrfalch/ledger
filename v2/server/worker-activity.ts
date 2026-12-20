import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import { displayStage } from '../core/parent-progress.js';
import { project } from '../lab/timeline.js';

export async function executionSnapshot(directory: string, space: string, item: string) {
  const file = await open(resolve(directory, space, item + '.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error();
    return project(JSON.parse(await file.readFile('utf8')));
  } finally { await file.close(); }
}

// Ephemeral evidence only. Never change a planning revision or a delivery gate.
export async function workerActivity(directory: string, view: SpaceView, now = Date.now()) {
  const files = new Set(await readdir(resolve(directory, view.space.id)).catch(() => []));
  if (!files.size) return;
  const visible = visibleTaskIds(view.entries);
  const candidates = view.entries.filter(e => visible.has(e.item.id) && files.has(e.item.id + '.json') &&
    (!displayStage(e) || displayStage(e) === 'Working'));
  const workers: NonNullable<SpaceView['workers']> = [];
  for (let i = 0; i < candidates.length; i += 8) {
    const batch = await Promise.all(candidates.slice(i, i + 8).map(async entry => {
      const id = entry.item.id;
      const timeline = await executionSnapshot(directory, view.space.id, id).catch(() => undefined);
      if (!timeline || timeline.events.at(-1)?.state !== 'claimed') return;
      const signal = timeline.events.filter(e => e.source === 'worker').at(-1);
      if (!signal || signal.state !== 'claimed' || !['claim', 'progress'].includes(signal.action) ||
          signal.at > now || now - signal.at >= 120_000) return;
      return { id, run: timeline.run, until: signal.at + 120_000,
        model: timeline.context?.model, machine: timeline.context?.workerName };
    }));
    for (const worker of batch) if (worker) workers.push(worker);
  }
  return workers.length ? workers : undefined;
}

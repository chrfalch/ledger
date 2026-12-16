import { linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PlanningStore } from '../core/planning.js';

export function openFixture(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'planning.sqlite');
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) throw Error('Expected a regular planning fixture file');
    return PlanningStore.open(file);
  }

  const staging = mkdtempSync(join(directory, '.seed-'));
  try {
    const stagedFile = join(staging, 'planning.sqlite');
    const store = PlanningStore.create(stagedFile);
    try {
      seed(store);
    } finally {
      store.close();
    }
    try {
      linkSync(stagedFile, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return PlanningStore.open(file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function seed(store: PlanningStore) {
  const spaces = [
    ['canvas', 'Canvas workshop'],
    ['release', 'v2 release planning'],
  ] as const;
  for (const [spaceId, title] of spaces) {
    store.apply({ action: 'create-space', operation: `seed-${spaceId}`, spaceId, title });
  }
  const items = [
    { id: 'shared-layout', kind: 'task', title: 'Verify independent layouts for shared items', spaces: ['canvas', 'release'] },
    { id: 'keyboard', kind: 'task', title: 'Add keyboard navigation between canvas cards', spaces: ['canvas'] },
    { id: 'inbox', kind: 'idea', title: 'Preview captured inbox notes before promotion', spaces: ['canvas'] },
    { id: 'baseline', kind: 'task', title: 'Compare placement and meter baselines', spaces: ['release'] },
    { id: 'handoff', kind: 'idea', title: 'Document the v2 fixture walkthrough', spaces: ['release'] },
  ] as const;
  for (const [index, { id, kind, title, spaces }] of items.entries()) {
    store.apply({ action: 'create', operation: `seed-${id}`, id, kind, title });
    for (const spaceId of spaces) {
      const key = { spaceId, itemId: id };
      const placement = store.apply({ action: 'add-placement', operation: `seed-add-${spaceId}-${id}`, revision: 0, ...key });
      store.apply({
        action: 'update-placement', operation: `seed-layout-${spaceId}-${id}`, revision: placement.revision,
        position: { x: spaceId === 'canvas' ? 80 + index * 280 : 140 + (index % 3) * 280, y: spaceId === 'canvas' ? 100 : 260 },
        folded: id === 'handoff', bookmarked: id === 'shared-layout' && spaceId === 'release', ...key,
      });
    }
  }
}

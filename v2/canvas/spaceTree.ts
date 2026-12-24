import type { Space } from '../core/planning.js';

export type SpaceRow = {
  space: Space;
  path: string;
  ancestors: string[];
  depth: number;
  hasChildren: boolean;
};

// Keep the directory's stable sibling order. Only presentation uses paths.
export function spaceTree(spaces: Space[]): SpaceRow[] {
  const children = new Map<string, Space[]>();
  const ids = new Set(spaces.map((space) => space.id));
  for (const space of spaces) {
    const parent = space.parentSpaceId && ids.has(space.parentSpaceId) ? space.parentSpaceId : '';
    const group = children.get(parent) ?? [];
    group.push(space);
    children.set(parent, group);
  }
  const rows: SpaceRow[] = [];
  const pending: { space: Space; ancestors: string[]; prefix: string }[] = [];
  function enqueue(parent: string, ancestors: string[], prefix: string) {
    const group = children.get(parent) ?? [];
    for (let i = group.length - 1; i >= 0; i--) pending.push({ space: group[i], ancestors, prefix });
  }
  enqueue('', [], '');
  while (pending.length) {
    const { space, ancestors, prefix } = pending.pop()!;
    const path = prefix + space.title;
    const hasChildren = children.has(space.id);
    rows.push({ space, path, ancestors, depth: ancestors.length, hasChildren });
    if (hasChildren) enqueue(space.id, [...ancestors, space.id], path + ' › ');
  }
  return rows;
}

// Two spaces may have the same name even under the same parent.
export function spaceChoices(spaces: Space[]) {
  const rows = spaceTree(spaces);
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { path } of rows) {
    if (seen.has(path)) duplicates.add(path);
    seen.add(path);
  }
  return rows.map((row) => ({
    ...row,
    label: duplicates.has(row.path) ? row.path + ' (' + row.space.id + ')' : row.path,
  }));
}

/** What the menu says about a space. `below` is what a folded space hides. */
export type SpaceMark = { needs: number; unseen: number; below: { needs: number; unseen: number } };

/** Counts for each space: the inbox rows that need the operator, and other tasks with unseen changes. */
export function spaceMarks(rows: Pick<SpaceRow, 'space' | 'ancestors'>[], needs: { space: string }[], unseen: ReadonlyMap<string, number>) {
  const marks = new Map<string, SpaceMark>(rows.map(({ space }) =>
    [space.id, { needs: 0, unseen: unseen.get(space.id) ?? 0, below: { needs: 0, unseen: 0 } }]));
  for (const { space } of needs) {
    const mark = marks.get(space);
    if (mark) mark.needs++;
  }
  for (const { space, ancestors } of rows) for (const id of ancestors) {
    const { below } = marks.get(id)!;
    below.needs += marks.get(space.id)!.needs;
    below.unseen += marks.get(space.id)!.unseen;
  }
  return marks;
}

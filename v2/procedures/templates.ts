import type { SpaceView } from '../core/planning.js';

type Entry = SpaceView['entries'][number];
const recorded = (e: Entry) =>
  !!e.updates?.length ||
  !!e.rows?.some((row) => !row.promoted && row.completed) ||
  !!e.delivery?.requirements.length ||
  !!e.npmLinks?.length;

// A source stays ordinary work once anything is recorded on it. Until then the
// board shows it as the template. Needs entries that kept their details.
// @ref LLP 0020#templates-and-runs-on-the-board
export function templateTrees(roots: string[], all: ReadonlyMap<string, Entry>) {
  const trees = new Map<string, Set<string>>();
  for (const root of roots) {
    const tree = new Set([root]);
    for (const id of tree)
      for (const row of all.get(id)?.rows ?? []) if (row.childId) tree.add(row.childId);
    if ([...tree].every((id) => all.has(id) && !recorded(all.get(id)!))) trees.set(root, tree);
  }
  return trees;
}

import { stage, stages, type CardBox } from './groups.js';

import { width } from './layout.js';

export type StageHeading = { label: string; count: number; span: number; clearance: number };

// Reconstruct headings from geometry so manual edits and live state changes
// cannot leave a heading claiming unrelated cards in the same horizontal band.
export function stageHeadings(cards: CardBox[], boxes: Map<string, { width: number; height: number }>,
  owner: Map<string, string>) {
  const headings = new Map<string, StageHeading>();
  const roots = cards.filter(c => !owner.has(c.entry.item.id));
  const bottom = (c: CardBox) => c.position.y + (boxes.get(c.entry.item.id)?.height ?? c.height);
  const right = Math.max(...roots.map(c => c.position.x + (boxes.get(c.entry.item.id)?.width ?? width)));
  for (const [index, label] of stages.entries()) {
    const band = roots.filter(c => stage(c.entry) === index);
    if (!band.length) continue;
    const first = band.sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)[0];
    const end = Math.max(...band.map(bottom));
    if (roots.some(c => stage(c.entry) !== index && c.position.y < end && bottom(c) > first.position.y - 32)) continue;
    const previous = Math.max(...roots.filter(c => bottom(c) <= first.position.y).map(bottom));
    headings.set(first.entry.item.id, {
      label, count: band.length, span: right - first.position.x,
      clearance: Math.min(160, first.position.y - previous),
    });
  }
  return headings;
}

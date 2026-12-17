import { stage, stages, type CardBox } from './groups.js';

// Reconstruct headings from geometry so manual edits and live state changes
// cannot leave a heading claiming unrelated cards in the same horizontal band.
export function stageHeadings(cards: CardBox[], boxes: Map<string, { width: number; height: number }>,
  owner: Map<string, string>) {
  const headings = new Map<string, string>();
  const roots = cards.filter(c => !owner.has(c.entry.item.id));
  const bottom = (c: CardBox) => c.position.y + (boxes.get(c.entry.item.id)?.height ?? c.height);
  for (const [index, label] of stages.entries()) {
    const band = roots.filter(c => stage(c.entry) === index);
    if (!band.length) continue;
    const first = band.sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)[0];
    const end = Math.max(...band.map(bottom));
    if (roots.some(c => stage(c.entry) !== index && c.position.y < end && bottom(c) > first.position.y - 32)) continue;
    headings.set(first.entry.item.id, label + ' · ' + band.length);
  }
  return headings;
}

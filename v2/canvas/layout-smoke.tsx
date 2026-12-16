import assert from 'node:assert/strict';
import { layered } from './layered';

// A long chain should use both dimensions and keep adjacent links short.
const chain = Array.from({ length: 12 }, (_, i) => ({
  id: String(i), parent: i ? String(i - 1) : undefined, height: 250, band: 0,
}));
for (const [w, h, columns, rows] of [[1400, 680, 4, 3], [360, 800, 2, 6]]) {
  const points = await layered(chain, w, h);
  const ordered = chain.map(v => points.get(v.id)!);
  assert.equal(new Set(ordered.map(p => p.x)).size, columns);
  assert.equal(new Set(ordered.map(p => p.y)).size, rows);
  assert.equal(new Set(ordered.map(p => [p.x, p.y].join())).size, chain.length);
  for (const [i, point] of ordered.entries()) {
    if (i) assert.equal(Math.abs(point.x - ordered[i - 1].x) + Math.abs(point.y - ordered[i - 1].y), 320);
  }
}

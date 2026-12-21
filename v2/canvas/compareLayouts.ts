// Run with tsx v2/canvas/compareLayouts.ts. Reports are informational for
// timings and width. Missing, overlapping or unstable boxes fail the run.
import { isDeepStrictEqual } from 'node:util';
import type { DisplayGraph, Geometry } from './displayGraph.js';
import { elkLayout } from './elkLayout.js';
import { examples } from './graphExamples.js';
import { packGraph } from './packGraph.js';

function inspect(graph: DisplayGraph, boxes: Geometry[]) {
  const byId = new Map(boxes.map(box => [box.id, box]));
  const siblings = new Map<string | undefined, Geometry[]>();
  let overlaps = 0, outOfBounds = 0, width = 0, height = 0;
  const headers = new Map(graph.nodes.map(n => [n.id, n.headerHeight ?? 0]));
  if (byId.size !== graph.nodes.length || byId.size !== boxes.length) throw Error('Wrong node count');
  for (const { id, parentId } of graph.nodes) {
    const box = byId.get(id);
    if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite) ||
        box.width <= 0 || box.height <= 0) throw Error('Invalid geometry for ' + id);
    const right = box.x + box.width, bottom = box.y + box.height;
    width = Math.max(width, right);
    height = Math.max(height, bottom);
    if (parentId !== undefined) {
      const frame = byId.get(parentId)!;
      if (box.x < frame.x || box.y < frame.y + headers.get(parentId)! ||
          right > frame.x + frame.width || bottom > frame.y + frame.height) outOfBounds++;
    } else if (box.x < 0 || box.y < 0) outOfBounds++;
    const peers = siblings.get(parentId) ?? [];
    for (const peer of peers) {
      if (peer.x < right && peer.y < bottom && peer.x + peer.width > box.x &&
          peer.y + peer.height > box.y) overlaps++;
    }
    peers.push(box);
    siblings.set(parentId, peers);
  }
  return { width: Math.ceil(width), height: Math.ceil(height), overlaps, outOfBounds };
}

const rows = [];
for (const [example, graph] of Object.entries(examples)) {
  for (const available of [390, 1280]) {
    for (const layout of [packGraph, elkLayout]) {
      const start = performance.now();
      const boxes = await layout(graph, available);
      const ms = +(performance.now() - start).toFixed(2);
      const stable = isDeepStrictEqual(boxes, await layout(graph, available));
      const metrics = inspect(graph, boxes);
      rows.push({ example, available, engine: layout.name, ...metrics, stable, ms });
      if (!stable || metrics.overlaps || metrics.outOfBounds) process.exitCode = 1;
    }
  }
}
console.table(rows);

import type { DisplayGraph, Geometry } from './displayGraph.js';

type Point = { x: number; y: number };
type Rect = { left: number; top: number; right: number; bottom: number };
type Port = Point & { dx: number; dy: number; cost: number };

const clearance = 6;
const turnCost = 60;
const sharedCost = 4;
const crampedCost = 1.5;
const radius = 14;
// Straight run before an arrowhead.
const lead = 18;
// The longest extra way that is worth keeping a line off a heading.
const headingDetour = 600;
// Lines run beside a box at one of these distances. The first fits between a
// frame and its cards, the second is the middle of the gap between boxes.
const lanes = [8, 20, 32];

const rect = (box: Geometry): Rect => ({ left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height });
const hits = (a: Point, b: Point, r: Rect, by: number) =>
  Math.max(a.x, b.x) > r.left - by && Math.min(a.x, b.x) < r.right + by &&
  Math.max(a.y, b.y) > r.top - by && Math.min(a.y, b.y) < r.bottom + by;

// Points along the curve that is drawn when nothing is in the way.
function direct(from: Rect, to: Rect, tracking: boolean, joinY = 0): Point[] {
  const x1 = (from.left + from.right) / 2, x2 = (to.left + to.right) / 2;
  const y1 = (from.top + from.bottom) / 2, y2 = (to.top + to.bottom) / 2;
  const down = y2 >= y1;
  const beside = Math.max(to.left - from.right, from.left - to.right) >= 0 &&
    Math.max(to.top - from.bottom, from.top - to.bottom) < 0;
  if (tracking && (to.top - from.bottom > 64 || (!beside && !down))) {
    const x = Math.min(from.left, to.left) - 22;
    return [{ x: from.left, y: y1 }, { x, y: y1 }, { x, y: y2 }, { x: to.left, y: y2 }];
  }
  let [a, b] = beside
    ? [{ x: x2 > x1 ? from.right : from.left, y: y1 }, { x: x2 > x1 ? to.left : to.right, y: y2 }]
    : [{ x: x1, y: down ? from.bottom : from.top }, { x: x2, y: down ? to.top : to.bottom }];
  const start = a;
  // A join runs straight past its tallest sibling first. See dependencyCurve.
  if (!beside && down) a = { x: a.x, y: Math.max(a.y, Math.min(b.y - 32, joinY)) };
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const c = beside ? { x: mx, y: a.y } : { x: a.x, y: my };
  const d = beside ? { x: mx, y: b.y } : { x: b.x, y: my };
  return [start, ...Array.from({ length: 25 }, (_, i) => {
    const t = i / 24, s = 1 - t;
    const at = (k: 'x' | 'y') => s*s*s * a[k] + 3*s*s*t * c[k] + 3*s*t*t * d[k] + t*t*t * b[k];
    return { x: at('x'), y: at('y') };
  })];
}

const length = (line: Point[]) => line.reduce((sum, p, i) => i ? sum + Math.abs(p.x - line[i - 1].x) + Math.abs(p.y - line[i - 1].y) : 0, 0);

function ports(box: Rect, end: boolean, arrow: boolean): Port[] {
  const x = (box.left + box.right) / 2, y = (box.top + box.bottom) / 2;
  const top = { x, y: box.top, dx: 0, dy: -1, cost: end && arrow ? 0 : 80 };
  const bottom = { x, y: box.bottom, dx: 0, dy: 1, cost: !end && arrow ? 0 : 80 };
  const left = { x: box.left, y, dx: -1, dy: 0, cost: arrow ? 40 : 0 };
  const right = { ...left, x: box.right, dx: 1, cost: arrow ? 40 : 10 };
  if (arrow && end) return [top, left, right].map(p => ({ ...p, x: p.x + p.dx * lead, y: p.y + p.dy * lead }));
  return [left, right, bottom, top];
}

// The cheapest path along box edges, preferring few turns. Two states for each
// crossing record the direction of travel.
function search(starts: Port[], ends: Port[], walls: Rect[], borders: Rect[], used: [Point, Point][]): Point[] | undefined {
  const axis = (low: 'left' | 'top', high: 'right' | 'bottom', key: 'x' | 'y') => [...new Set([
    ...walls.flatMap(w => lanes.flatMap(d => [w[low] - d, w[high] + d])),
    ...[...starts, ...ends].map(p => p[key]),
  ])].sort((a, b) => a - b);
  const xs = axis('left', 'right', 'x'), ys = axis('top', 'bottom', 'y');
  const width = xs.length, size = width * ys.length;
  const point = (n: number): Point => ({ x: xs[n % width], y: ys[Math.floor(n / width)] });
  const index = (p: Point) => ys.indexOf(p.y) * width + xs.indexOf(p.x);
  // Mark the steps right (0) and down (1) from each crossing once, so the
  // search never scans the boxes again.
  const marks = new Uint8Array(size * 2);
  const first = (values: number[], over: number) => {
    let low = 0, high = values.length;
    while (low < high) { const mid = (low + high) >> 1; if (values[mid] > over) high = mid; else low = mid + 1; }
    return low;
  };
  const mark = (r: Rect, by: number, bit: number) => {
    const left = first(xs, r.left - by), top = first(ys, r.top - by);
    // A step belongs to the box if any part of it lies inside.
    for (let y = Math.max(0, top - 1); y < ys.length && ys[y] < r.bottom + by; y++)
      for (let x = Math.max(0, left - 1); x < width && xs[x] < r.right + by; x++) {
        if (y >= top) marks[(y * width + x) * 2] |= bit;
        if (x >= left) marks[(y * width + x) * 2 + 1] |= bit;
      }
  };
  for (const wall of walls) { mark(wall, clearance, 1); mark(wall, 12, 2); }
  for (const border of borders) mark(border, 12, 2);
  for (const [p, q] of used) mark({ left: Math.min(p.x, q.x), right: Math.max(p.x, q.x), top: Math.min(p.y, q.y), bottom: Math.max(p.y, q.y) }, 1, p.x === q.x ? 8 : 4);
  const cost = new Float64Array(size * 2).fill(Infinity);
  const from = new Int32Array(size * 2).fill(-1);
  const heap: [number, number][] = [];
  const push = (c: number, s: number) => {
    let i = heap.push([c, s]) - 1;
    while (i && heap[(i - 1) >> 1][0] > c) { heap[i] = heap[(i - 1) >> 1]; i = (i - 1) >> 1; }
    heap[i] = [c, s];
  };
  const pop = () => {
    const first = heap[0], last = heap.pop()!;
    if (heap.length) {
      let i = 0;
      for (let k = 1; k < heap.length; k = 2 * i + 1) {
        if (k + 1 < heap.length && heap[k + 1][0] < heap[k][0]) k++;
        if (heap[k][0] >= last[0]) break;
        heap[i] = heap[k]; i = k;
      }
      heap[i] = last;
    }
    return first;
  };
  // Never overestimates, so the first finished route is still the cheapest.
  const remaining = (n: number) => {
    const p = point(n);
    return Math.min(...ends.map(e => Math.abs(e.x - p.x) + Math.abs(e.y - p.y) + e.cost));
  };
  const closed = new Uint8Array(size * 2);
  const reach = (state: number, c: number, previous: number) => {
    if (c >= cost[state]) return;
    cost[state] = c; from[state] = previous; push(c + remaining(state >> 1), state);
  };
  const outward = (p: Port, n: number) => {
    const q = point(n);
    return (q.x - p.x) * p.dx >= 0 && (q.y - p.y) * p.dy >= 0;
  };
  for (const p of starts) reach(index(p) * 2 + (p.dx ? 0 : 1), p.cost, -1);
  const startAt = new Map(starts.map(p => [index(p), p]));
  const endAt = new Map(ends.map(p => [index(p), p]));
  let best = Infinity, last = -1;
  while (heap.length) {
    const [bound, state] = pop();
    if (bound >= best) break;
    const c = cost[state];
    if (closed[state]) continue;
    closed[state] = 1;
    const n = state >> 1, dir = state & 1, x = n % width;
    const end = endAt.get(n);
    if (end && (end.dx ? 0 : 1) === dir && from[state] >= 0 && outward(end, from[state] >> 1)) {
      if (c + end.cost < best) { best = c + end.cost; last = state; }
      continue;
    }
    const a = point(n);
    for (const [next, way] of [[x ? n - 1 : -1, 0], [x + 1 < width ? n + 1 : -1, 0], [n - width, 1], [n + width, 1]]) {
      if (next < 0 || next >= size) continue;
      const leaving = from[state] < 0 && startAt.get(n);
      if (leaving && ((leaving.dx ? 0 : 1) !== way || !outward(leaving, next))) continue;
      const b = point(next);
      const flags = marks[Math.min(n, next) * 2 + way];
      // A port touches its own box. Every other step keeps its distance.
      if (leaving || endAt.has(next) ? walls.some(w => hits(a, b, w, 0)) : flags & 1) continue;
      const step = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
      reach(next * 2 + way, c + step * (flags & (way ? 8 : 4) ? sharedCost : flags & 2 ? crampedCost : 1) + (way === dir ? 0 : turnCost), state);
    }
  }
  if (last < 0) return;
  const path: Point[] = [];
  for (let s = last; s >= 0; s = from[s]) path.unshift(point(s >> 1));
  return path.filter((p, i) => !i || i === path.length - 1 ||
    !((path[i - 1].x === p.x && p.x === path[i + 1].x) || (path[i - 1].y === p.y && p.y === path[i + 1].y)));
}

export function roundedPath(points: Point[]) {
  let d = `M${points[0].x},${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [a, p, b] = [points[i - 1], points[i], points[i + 1]];
    const toward = (q: Point) => {
      const length = Math.abs(q.x - p.x) + Math.abs(q.y - p.y);
      const r = Math.min(radius, length / 2) / length;
      return `${p.x + (q.x - p.x) * r},${p.y + (q.y - p.y) * r}`;
    };
    d += ` L${toward(a)} Q${p.x},${p.y} ${toward(b)}`;
  }
  const end = points.at(-1)!;
  return d + ` L${end.x},${end.y}`;
}

// Take a line around tasks and groups it does not belong to, and off the
// headings of its own groups. Lines with a clear way keep their curve. The endpoints never change.
export function routeEdges({ nodes, edges }: DisplayGraph, geometry: Map<string, Geometry>): Map<string, Point[]> {
  const result = new Map<string, Point[]>();
  const byId = new Map(nodes.map(node => [node.id, node]));
  const parent = (id: string) => byId.get(id)?.sideOf ?? byId.get(id)?.parentId;
  const inside = new Map<string | undefined, string[]>();
  for (const { id } of nodes) inside.set(parent(id), [...inside.get(parent(id)) ?? [], id]);
  const joins = new Map<string, number>();
  for (const { kind, source, target } of edges) if (kind === 'dependency') {
    const box = geometry.get(source)!;
    joins.set(target, Math.max(joins.get(target) ?? 0, box.y + box.height));
  }
  const used: { source: string; line: [Point, Point] }[] = [];
  for (const edge of edges) {
    const target = edge.boundaryId ?? edge.target;
    const open = new Set<string>();
    for (const end of [edge.source, target]) for (let at = parent(end); at; at = parent(at)) open.add(at);
    if (open.has(edge.source) || open.has(target)) continue;
    // Deliveries inside one task keep their short arrows.
    if (byId.get(edge.source)?.sideOf && parent(edge.source) === parent(target)) continue;
    // Boxes on the way: everything beside an endpoint or one of its parents.
    const others = [undefined, ...open].flatMap(id => inside.get(id) ?? [])
      .filter(id => !open.has(id) && id !== edge.source && id !== target).map(id => rect(geometry.get(id)!));
    const from = rect(geometry.get(edge.source)!), to = rect(geometry.get(target)!);
    const tracking = edge.kind === 'tracking';
    const headings = [...open].map(id => {
      const box = geometry.get(id)!, node = byId.get(id)!;
      return { left: box.x, top: box.y, bottom: box.y + (node.headerHeight ?? node.height),
        right: box.x + (node.kind === 'group' || box.stacked ? box.width : node.width) };
    });
    const line = direct(from, to, tracking, edge.kind === 'dependency' ? joins.get(target) : undefined);
    const over = (walls: Rect[]) => line.some((p, i) => i && walls.some(r => hits(line[i - 1], p, r, 0)));
    const strays = over(others);
    if (!strays && !over(headings)) continue;
    const borders = [...open].flatMap(id => {
      const r = rect(geometry.get(id)!);
      return [{ ...r, right: r.left }, { ...r, left: r.right }, { ...r, bottom: r.top }, { ...r, top: r.bottom }];
    });
    const path = search(ports(from, false, !tracking), ports(to, true, !tracking), [...others, ...headings, from, to], borders,
      used.filter(u => u.source !== edge.source).map(u => u.line));
    if (!path) continue;
    if (!tracking) {
      // The search stops short of the arrowhead. Finish at the box itself.
      const end = path.at(-1)!;
      const tip = end.y < to.top ? { x: end.x, y: to.top } : { x: end.x < to.left ? to.left : to.right, y: end.y };
      if (path.length > 1 && (path.at(-2)!.x === tip.x) === (end.x === tip.x) && (path.at(-2)!.y === tip.y) === (end.y === tip.y)) path.pop();
      path.push(tip);
    }
    if (!strays && length(path) > length(line) + headingDetour) continue;
    result.set(edge.id, path);
    path.forEach((p, i) => { if (i) used.push({ source: edge.source, line: [path[i - 1], p] }); });
  }
  return result;
}

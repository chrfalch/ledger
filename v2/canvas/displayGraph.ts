// Serializable input shared by the production packer and layout experiments.
// Coordinates in the result are absolute, including children of frames.
export type DisplayNode = {
  id: string;
  parentId?: string;
  width: number;
  height: number;
  headerHeight?: number;
  compact?: boolean;
  // Optional placement hint for a resource beside its owning card.
  sideOf?: string;
  row?: number;
  kind: 'task' | 'group' | 'idea' | 'pr' | 'issue' | 'npm';
};
export type DisplayEdge = {
  id: string;
  // Dependencies flow prerequisite → task. Order edges point at the prerequisite.
  // Delivery and tracking run from a task to the observed resource.
  source: string;
  target: string;
  kind: 'dependency' | 'delivery' | 'tracking' | 'order';
  taskId: string;
};
export type DisplayGraph = { nodes: DisplayNode[]; edges: DisplayEdge[] };
export type Geometry = { id: string; x: number; y: number; width: number; height: number };

// Keep unrelated peers in input order. If collapsing shared evidence onto a
// single glyph introduces a cycle, retain every remaining row in input order.
export function orderedRows<T extends { id: string }>(rows: T[], needs: (row: T) => Iterable<string>): T[] {
  const pending = new Map(rows.map(row => [row.id, row]));
  const result: T[] = [];
  while (pending.size) {
    const row = rows.find(r => pending.has(r.id) && !Array.from(needs(r)).some(id => pending.has(id)));
    if (!row) break;
    result.push(row);
    pending.delete(row.id);
  }
  return [...result, ...pending.values()];
}

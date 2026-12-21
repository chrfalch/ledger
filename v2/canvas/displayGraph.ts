// Serializable input shared by the production packer and layout experiments.
// Coordinates in the result are absolute, including children of frames.
export type DisplayNode = {
  id: string;
  parentId?: string;
  width: number;
  height: number;
  headerHeight?: number;
  compact?: boolean;
  summary?: string;
  foldedIds?: string[];
  // Private resource in the delivery lane inside this task.
  sideOf?: string;
  row?: number;
  kind: 'task' | 'group' | 'idea' | 'pr' | 'issue' | 'npm';
};
export type DisplayEdge = {
  id: string;
  label?: string;
  // Prerequisite → dependent. Passive tracking is drawn without a marker.
  source: string;
  target: string;
  // Cross-task arrow tip only. Keep target for ranking and inspection.
  boundaryId?: string;
  kind: 'dependency' | 'delivery' | 'tracking' | 'order';
  taskId: string;
};
export type DisplayGraph = { nodes: DisplayNode[]; edges: DisplayEdge[] };
export type Geometry = { stacked?: boolean; id: string; x: number; y: number; width: number; height: number };

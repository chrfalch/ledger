import type { StepRule } from '../core/step.js';

export type ConditionalId = 'ask' | 'approval' | 'work' | 'skip' | 'join';
type Point = { x: number; y: number };
type Box = { width: number; height: number };
type Step = Box & { id: ConditionalId };
type Edge = { id: string; sources: ConditionalId[]; targets: ConditionalId[]; labels: (Box & { text: string })[] };
export type ConditionalLayout = Box & {
  nodes: (Step & Point)[];
  edges: { id: string; source: ConditionalId; target: ConditionalId; path: string; label?: Point & { text: string } }[];
};

const layerGap = 26;
const labelHeight = 16;
const labelledGap = 2 * layerGap + labelHeight;
const sizes = {
  ask: { width: 220, height: 88 },
  approval: { width: 144, height: 64 },
  work: { width: 138, height: 80 },
  skip: { width: 122, height: 80 },
  join: { width: 10, height: 10 },
};

// Reserve space before the asynchronous layout arrives. Each labelled edge
// occupies an intermediate layer. Work and skip occupy the same final rank.
export function conditionalSize(rule: StepRule): Box {
  return {
    width: 280,
    height: (rule.when ? sizes.ask.height + labelledGap : 0) +
      (rule.approvalRequired ? sizes.approval.height + labelledGap : 0) +
      sizes.work.height + layerGap + sizes.join.height,
  };
}

// Pure ELK JSON. These local IDs represent possible outcomes inside one
// step. Declining pauses at approval and never creates a path to the join.
export function conditionalGraph(rule: StepRule) {
  if (!rule.when && !rule.approvalRequired) throw Error('Expected a conditional step');
  const children: Step[] = [];
  const edges: Edge[] = [];
  function add(id: ConditionalId) {
    children.push({ id, ...sizes[id] });
  }
  function link(source: ConditionalId, target: ConditionalId, text?: string) {
    edges.push({ id: source + '-' + target, sources: [source], targets: [target],
      labels: text ? [{ text, width: text.length * 7, height: labelHeight }] : [] });
  }
  if (rule.when) {
    add('ask');
    link('ask', rule.approvalRequired ? 'approval' : 'work', 'Yes');
    link('ask', 'skip', 'No');
  }
  if (rule.approvalRequired) {
    add('approval');
    link('approval', 'work', 'Approve');
    link('approval', 'skip', 'Skip');
  }
  add('work');
  add('skip');
  add('join');
  link('work', 'join');
  link('skip', 'join');
  return {
    id: 'conditional',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.edgeRouting': 'SPLINES',
      'elk.spacing.nodeNode': '18',
      'elk.layered.spacing.nodeNodeBetweenLayers': String(layerGap),
      'elk.padding': '[top=0,left=0,bottom=0,right=0]',
      'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    },
    children, edges,
  };
}

type Graph = ReturnType<typeof conditionalGraph>;
type Positioned = Box & {
  children: (Step & Point)[];
  edges: (Edge & { sections: { startPoint: Point; endPoint: Point }[] })[];
};
type Engine = { layout(g: Graph): Promise<Positioned> };
let engine: Promise<Engine> | undefined;

async function arrange(graph: Graph, size: Box): Promise<ConditionalLayout> {
  // Keep a literal for Vite splitting, but use the adapter types above to
  // avoid elkjs 0.12's invalid generic declarations in strict NodeNext.
  const elk = await (engine ??= import('elkjs/lib/elk.bundled.js' as string).then(module => {
    const Elk = module.default as unknown as new () => Engine;
    return new Elk();
  }));
  const result = await elk.layout(graph);
  const offset = (size.width - result.width) / 2;
  // Keep entry and exit aligned with the parent flow, even when one branch
  // has an extra approval. Move their ELK ports by the same amount.
  const shift = new Map<ConditionalId, number>();
  const nodes = result.children.map(({ id, width, height, x, y }) => {
    const dx = y === 0 || id === 'join' ? (size.width - width) / 2 - x : offset;
    shift.set(id, dx);
    return { id, x: x + dx, y, width, height };
  });
  const edges = result.edges.map(({ id, sources: [source], targets: [target], sections, labels }) => {
    const { startPoint: start, endPoint: end } = sections[0];
    const x = start.x + shift.get(source)!;
    const y = start.y;
    const tx = end.x + shift.get(target)!;
    const ty = end.y;
    // Bend near the fork so the long bypass clears the approval card.
    const bend = Math.min(ty - y, labelledGap) / 2;
    const forkEnd = y + bend * 2;
    const path = `M${x},${y} C${x},${y + bend} ${tx},${y + bend} ${tx},${forkEnd}` +
      (ty > forkEnd ? ` V${ty}` : '');
    const text = labels[0]?.text;
    if (!text) return { id, source, target, path };
    // Offset from the midpoint of the curve, keeping short labels by their branch.
    const lx = (x + tx) / 2 + (target === 'skip' ? 1 : -1) * (text.length * 3.5 + 14);
    return { id, source, target, path, label: { text, x: lx, y: y + bend } };
  });
  return { ...size, nodes, edges };
}

// Exactly three variants, shared by all definitions. Construct before async
// work so the cache holds neither the condition text nor any workflow data.
const layouts = new Map<string, Promise<ConditionalLayout>>();
export function conditionalLayout(rule: StepRule): Promise<ConditionalLayout> {
  const key = [!!rule.when, !!rule.approvalRequired].join('/');
  const cached = layouts.get(key);
  if (cached) return cached;
  const pending = arrange(conditionalGraph(rule), conditionalSize(rule)).catch(error => {
    layouts.delete(key);
    engine = undefined;
    throw error;
  });
  layouts.set(key, pending);
  return pending;
}

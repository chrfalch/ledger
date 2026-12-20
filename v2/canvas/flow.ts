import type { Position, SpaceView } from '../core/planning.js';
import type { NpmEvidence } from '../core/npm-requirements.js';
import type { PrNode } from '../core/pr-graph.js';
import { checklistHeight, width } from './layout.js';
import { boundary, structure, type CardBox, type Frame } from './groups.js';

type IssueNode = NonNullable<SpaceView['issueNodes']>[number];
type ReleaseNode = {
  measuredHeight?: number;
  npm: Pick<NpmEvidence, 'name' | 'version' | 'status' | 'checkedAt'>;
  links: { taskId: string; condition: 'publication' | null }[];
};
export type ExternalNode = (PrNode & { issue?: IssueNode }) | ReleaseNode;
export function externalNodes(prs: PrNode[] = [], issues: IssueNode[] = [], entries: SpaceView['entries'] = []): ExternalNode[] {
  // Share evidence by package version. The requirement belongs to each edge.
  const releases = new Map<string, ReleaseNode>();
  for (const entry of entries) for (const link of entry.npmLinks ?? []) {
    if (link.removed) continue;
    const { name, version, status, checkedAt, taskId, kind } = link;
    const key = name + '@' + version;
    const node = releases.get(key) ?? { npm: { name, version, status, checkedAt }, links: [] };
    node.links.push({ taskId, condition: kind === 'delivery' ? 'publication' : null });
    releases.set(key, node);
  }
  return [...prs, ...issues.filter(issue => !issue.removed).map(issue => ({
    ...issue, issue, links: issue.taskIds.map(taskId => ({ taskId, condition: null })),
  })), ...releases.values()];
}
export const externalId = (node: ExternalNode) => 'npm' in node
  ? 'npm:' + node.npm.name + '@' + node.npm.version
  : (node.issue ? 'issue:' : 'pr:') + node.repoId + ':' + node.number;

export const pullSize = { width: 188, height: 130 };
export const externalHeight = (node: ExternalNode) =>
  'npm' in node ? node.measuredHeight ?? 94 : pullSize.height;

export function cardLlps(entry: CardBox['entry']) {
  return entry.item.kind === 'task' ? entry.llps : undefined;
}

export function cardRepository({ item }: CardBox['entry']) {
  return item.kind === 'task' ? item.description?.repository : undefined;
}

export function flowSummary({ item, updates, completion }: CardBox['entry']) {
  if (item.kind !== 'task') return '';
  const { goal, context } = item.description ?? {};
  const report = updates?.[0];
  const oldWait = report?.stage === 'Waiting' && completion && (completion.stage !== 'Waiting' || completion.needsLocalWork);
  return [goal, context, oldWait ? undefined : report?.note].map(text => text?.trim())
    .find(text => text && text !== item.title) ?? '';
}

const gap = 40;
const inset = 16;
type Block = { width: number; height: number; place: (x: number, y: number) => void };

// Compute a separate projection. No saved coordinates, stage ordering or
// viewport transforms participate in the dependency ranks.
export function flowLayout(cards: CardBox[], prs: ExternalNode[], available: number) {
  const { byId, header } = structure(cards);
  const boxes = new Map<string, Frame>();
  const owner = new Map<string, string>();
  const children = new Map<string | undefined, string[]>();
  for (const { entry: { item } } of cards) {
    const parent = item.parentId && byId.has(item.parentId) ? item.parentId : undefined;
    if (parent) owner.set(item.id, parent);
    const siblings = children.get(parent) ?? [];
    siblings.push(item.id);
    children.set(parent, siblings);
  }
  for (const [parent, ids] of children) {
    if (!parent) continue;
    const order = new Map(byId.get(parent)!.entry.rows?.map((row, i) => [row.childId, i]));
    ids.sort((a,b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
  }
  // Lift a cross-frame dependency to the first pair of sibling blocks.
  const needs = new Map<string, Set<string>>();
  for (const { entry } of cards) for (const dep of entry.dependencyIds ?? []) {
    if (!byId.has(dep)) continue;
    const [from, to] = boundary(dep, entry.item.id, owner);
    if (from === to || owner.get(from) !== owner.get(to)) continue;
    const set = needs.get(to) ?? new Set();
    set.add(from);
    needs.set(to, set);
  }
  const positions = new Map<string, Position>();
  const pulls = new Map<string, Position>();
  const attached = new Map<string, ExternalNode[]>();
  for (const pr of prs) {
    const ids = pr.links.map(l => l.taskId).filter(id => byId.has(id));
    if (!ids.length || ids.some(id => owner.get(id) !== owner.get(ids[0]))) continue;
    const list = attached.get(ids[0]) ?? [];
    list.push(pr);
    attached.set(ids[0], list);
  }

  // A short terminal branch can share the prerequisite's row. Keep
  // the continuing path below it, even on a narrow canvas.
  const after = new Map<string, string[]>();
  for (const [id, deps] of needs) for (const dep of deps) {
    const ids = after.get(dep) ?? [];
    ids.push(id);
    after.set(dep, ids);
  }
  const branches = new Map<string, string>();
  for (const [id, next] of after) {
    if (attached.has(id) || children.has(id) || next.length !== 2) continue;
    const leaf = next.find(k => !after.has(k));
    if (leaf && next.some(k => after.has(k)) && needs.get(leaf)?.size === 1 &&
        !children.has(leaf) && !attached.has(leaf) && byId.get(leaf)!.height === 52)
      branches.set(id, leaf);
  }
  const narrow = new Set(branches.values());
  function block(id: string, room: number): Block {
    const card = byId.get(id)!;
    const group = children.get(id);
    const { rows, height } = header(id);
    const references = cardLlps(card.entry)?.length ? 32 : 0;
    const top = height + 40 + references;
    const inside = group && pack(group, room - inset * 2);
    const w = inside ? Math.max(360, inside.width + inset * 2) : width;
    const h = inside ? top + inside.height + inset : card.height === 52 ? 76 :
      card.entry.item.kind === 'idea' ? card.height : 94 + references + (cardRepository(card.entry) ? 22 : 0) + (flowSummary(card.entry) ? 54 : 0) +
        checklistHeight(rows);
    if (inside) boxes.set(id, { width: w, height: h, rows, count: group!.length });
    const side = attached.get(id) ?? [];
    const branch = branches.get(id);
    const sideHeight = branch ? 86 : side.reduce((sum, node) => sum + externalHeight(node) + inset, -inset);
    return {
      width: w + (side.length || branch ? gap + pullSize.width : 0), height: Math.max(h, sideHeight),
      place(x, y) {
        const dy = Math.max(0, (sideHeight - h) / 2);
        positions.set(id, { x, y: y + dy });
        heights.set(id, h);
        inside?.place(x + inset, y + dy + top);
        if (branch) {
          positions.set(branch, { x: x + w + gap, y: y + Math.max(0, (h - sideHeight) / 2) });
          heights.set(branch, sideHeight);
        }
        let sideY = y + Math.max(0, (h - sideHeight) / 2);
        for (const node of side) {
          pulls.set(externalId(node), { x: x + w + gap, y: sideY });
          sideY += externalHeight(node) + inset;
        }
      },
    };
  }

  function pack(ids: string[], room: number): Block {
    const remaining = new Set(ids.filter(id => !narrow.has(id)));
    const placed: { center: boolean; node: Block; x: number; y: number }[] = [];
    let y = 0, span = 0;
    while (remaining.size) {
      const rank = [...remaining].filter(id => ![...needs.get(id) ?? []].some(dep => remaining.has(dep)));
      // Collapsing independent trees into frames can introduce a cycle
      // even in a valid task DAG. Keep every frame visible in that case.
      if (!rank.length) rank.push(remaining.values().next().value!);
      const fork = rank.length > 1 && [...needs.get(rank[0]) ?? []].some(dep =>
        rank.every(id => needs.get(id)?.has(dep)));
      const join = rank.length > 1 && (after.get(rank[0]) ?? []).some(next =>
        rank.every(id => needs.get(next)?.has(id)));
      // Keep a pair of parallel tasks together on phones, even inside a frame.
      const budget = fork || join ? Math.max(room, width * 2 + gap) : room;
      let x = 0, rowHeight = 0;
      for (const id of rank) {
        remaining.delete(id);
        const node = block(id, room);
        if (x && x + node.width > budget) {
          y += rowHeight + gap;
          x = rowHeight = 0;
        }
        const center = rank.length === 1 && !branches.has(id) &&
          ((after.get(id)?.length ?? 0) > 1 || (needs.get(id)?.size ?? 0) > 1);
        placed.push({ node, x, y, center });
        span = Math.max(span, x + node.width);
        x += node.width + gap;
        rowHeight = Math.max(rowHeight, node.height);
      }
      y += rowHeight + gap;
    }
    return { width: span, height: y - gap, place(left, top) {
      for (const p of placed) p.node.place(left + (p.center ? (span - p.node.width) / 2 : p.x), top + p.y);
    } };
  }
  const heights = new Map<string, number>();
  pack(children.get(undefined) ?? [], available).place(0, 0);
  return { boxes, owner, pulls, narrow, cards: cards.map(c => ({
    ...c, height: heights.get(c.entry.item.id)!, position: positions.get(c.entry.item.id)!,
  })) };
}

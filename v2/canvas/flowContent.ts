import type { SpaceView } from '../core/planning.js';
import type { NpmEvidence } from '../core/npm-requirements.js';
import type { PrNode } from '../core/pr-graph.js';
import type { CardBox } from './groups.js';

type IssueNode = NonNullable<SpaceView['issueNodes']>[number];
type ReleaseNode = {
  measuredHeight?: number;
  npm: Pick<NpmEvidence, 'name' | 'version' | 'status' | 'checkedAt'>;
  links: { taskId: string; condition: 'publication' | null }[];
};
export type ExternalNode = (PrNode & { issue?: IssueNode; measuredHeight?: number }) | ReleaseNode;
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
  node.measuredHeight ?? ('npm' in node ? 94 : pullSize.height);

export function cardLlps(entry: CardBox['entry']) {
  return entry.item.kind === 'task' ? entry.llps : undefined;
}

export function cardRepository({ item }: CardBox['entry']) {
  return item.kind === 'task' ? item.description?.repository : undefined;
}

// Identify a run by what it was started for. Titles are often identical.
export function runLabel({ run }: CardBox['entry'], time = false) {
  if (!run) return;
  const date = new Date(run.startedAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric',
    ...(time && { hour: '2-digit', minute: '2-digit' }) });
  const subject = run.machine ?? (run.repo && run.repo + '#' + run.number);
  return ['Run', subject, date].filter(Boolean).join(' · ');
}

// Two optional lines above the state. Reserve the same height the card styles use.
export const labelHeight = (entry: CardBox['entry'], group = false) =>
  (!group && cardRepository(entry) ? 22 : 0) + (entry.run ? 22 : 0);

export function flowSummary({ item, updates, completion, stepState }: CardBox['entry']) {
  if (item.kind !== 'task') return '';
  if (stepState && stepState.status !== 'ready') return stepState.reason;
  const { goal, context } = item.description ?? {};
  const report = updates?.[0];
  const oldWait = report?.stage === 'Waiting' && completion && (completion.stage !== 'Waiting' || completion.needsLocalWork);
  return [goal, context, oldWait ? undefined : report?.note].map(text => text?.trim())
    .find(text => text && text !== item.title) ?? '';
}

// The same PR can satisfy one owner but still block another (e.g. a
// different base). Use that task's evaluation, never the badge alone.
export function deliveryRole(node: ExternalNode, owner?: CardBox['entry']) {
  const link = node.links.find(l => l.taskId === owner?.item.id);
  // A link without a condition asks nothing of the task, so there is nothing to say.
  if (!link?.condition || ('issue' in node && node.issue)) return;
  const satisfied = 'npm' in node ? node.npm.status === 'published' :
    owner?.delivery?.requirements.some(gate => gate.repo === node.repo && gate.number === node.number &&
      gate.condition === link.condition && gate.outcome === 'satisfied') ?? false;
  return { label: 'Requires ' + link.condition, satisfied };
}

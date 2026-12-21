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

export function flowSummary({ item, updates, completion }: CardBox['entry']) {
  if (item.kind !== 'task') return '';
  const { goal, context } = item.description ?? {};
  const report = updates?.[0];
  const oldWait = report?.stage === 'Waiting' && completion && (completion.stage !== 'Waiting' || completion.needsLocalWork);
  return [goal, context, oldWait ? undefined : report?.note].map(text => text?.trim())
    .find(text => text && text !== item.title) ?? '';
}

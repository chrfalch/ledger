// Synthetic inputs only. These are examples of what to display, never commands.
import type { DeliveryStep, Source } from '../core/delivery-order.js';
import { parentProgress } from '../core/parent-progress.js';
import type { SpaceView } from '../core/planning.js';
import type { PrNode } from '../core/pr-graph.js';
import type { Update } from '../core/progress.js';
import type { DisplayGraph } from './displayGraph.js';
import { externalNodes, type ExternalNode } from './flowContent.js';
import type { CardBox } from './groups.js';
import { layout } from './layout.js';
import { projectGraph } from './projection.js';

type Entry = SpaceView['entries'][number];
type Example = { cards: CardBox[]; external: ExternalNode[] };
const at = Date.UTC(2026, 11, 21, 10);
const repo = 'example/app';

function task(id: string, title: string, options: {
  parent?: string; needs?: string[]; stage?: Update['stage']; note?: string;
  checklist?: [string, boolean][]; steps?: DeliveryStep[]; repository?: string;
} = {}): Entry {
  const { parent, needs, stage, note, checklist, steps, repository } = options;
  return {
    item: { id, kind: 'task', title, revision: 1, ...(parent && { parentId: parent }),
      ...(repository && { description: { repository, goal: '', context: '', acceptanceCriteria: '', links: [] } }) },
    placement: { itemId: id, spaceId: 'example', position: null, folded: false, bookmarked: false, revision: 1 },
    rows: checklist?.map(([label, completed], position) => ({
      rowId: id + '-' + position, parentId: id, position, revision: 1, title: label, link: null, completed, promoted: false,
    })) ?? [],
    dependencyIds: needs ?? [], deliverySteps: steps ?? [],
    updates: stage ? [{ agent: 'Example', at, stage, revision: 1, note: note ?? title }] : [],
  };
}

function example(entries: Entry[], prs: PrNode[] = [], issues: SpaceView['issueNodes'] = []): Example {
  const byId = new Map(entries.map(e => [e.item.id, e]));
  for (const { item } of entries) {
    if (!item.parentId) continue;
    const parent = byId.get(item.parentId)!;
    parent.item.containerOnly = true;
    item.sourceRowId = 'child-' + item.id;
    parent.rows!.push({ rowId: item.sourceRowId, childId: item.id, parentId: item.parentId,
      title: item.title, position: parent.rows!.length, revision: 1, link: null, completed: false, promoted: true });
  }
  parentProgress(entries, new Map(entries.map(e => [e.item.id, e.updates ?? []])), new Set(byId.keys()));
  return { cards: layout(entries), external: externalNodes(prs, issues, entries) };
}

function pr(taskId: string, number: number, title: string, overrides: Partial<PrNode> = {}): PrNode {
  return { repo, repoId: '1', number, title, state: 'open', observedAt: at, fresh: true,
    checks: 'SUCCESS', approvals: [], changesRequested: [], links: [{ taskId, condition: 'merge' }], ...overrides };
}

function step(source: Source, requires: Source, nextAction: string): DeliveryStep {
  return { source, prerequisites: [requires], state: 'waiting', revision: 1, nextAction,
    fulfilment: 'operator', reasons: [nextAction] };
}

const fix = example([
  task('fix', 'Preserve settings on upgrade', { stage: 'Working', repository: repo,
    checklist: [['Reproduce the reset', true], ['Add a migration test', true], ['Check an older profile', false]] }),
], [pr('fix', 42, 'Migrate saved settings before applying defaults', { state: 'draft', checks: 'PENDING', approvals: [], changesRequested: [] })]);

const release: Source = { type: 'npm', taskId: 'cli', name: '@expo/code-review-cli', version: '0.27.1' };
const cli = task('cli', 'Quote the provider error when a review pass stalls', {
  parent: 'tools', stage: 'Waiting', repository: 'expo/code-review-cli', note: 'Awaiting merge of #124',
  steps: [step(release, { type: 'pr', taskId: 'cli', repoId: '2', number: 124 }, 'Wait for CLI merge')],
});
cli.npmLinks = [{ taskId: 'cli', name: release.name, version: release.version, revision: 1, kind: 'delivery',
  removed: false, status: 'missing', checkedAt: at, nextCheckAt: at + 900000, integrity: null }];
const reviewTools = example([
  task('tools', 'Surface provider errors in Expo reviews'), cli,
  task('bump', 'Bump the review CLI to 0.27.1', { parent: 'tools', stage: 'Working', repository: 'expo/expo',
    steps: [step({ type: 'pr', taskId: 'bump', repoId: '3', number: 55849 }, release, 'Wait for publication before merging')] }),
], [
  pr('cli', 124, 'Quote the provider error on a stalled pass', { repo: 'expo/code-review-cli', repoId: '2' }),
  pr('bump', 55849, 'Bump the review CLI to 0.27.1', { repo: 'expo/expo', repoId: '3', state: 'draft', checks: 'PENDING', approvals: [], changesRequested: [] }),
]);

// The same pipeline when adoption belongs to the fix itself. Keep the
// final PR visible even when the completed child starts compact.
function completedTools() {
  const fix = task('cli', cli.item.title, { stage: 'Verified', repository: 'expo/code-review-cli' });
  const bump = task('bump', 'Bump expo/expo to code review CLI 0.27.1',
    { parent: 'cli', stage: 'Verified', repository: 'expo/expo' });
  bump.placement.folded = true;
  fix.npmLinks = [{ ...cli.npmLinks![0], status: 'published' }];
  const prs = [fix, bump].map((owner, index) => {
    const original = reviewTools.cards.find(c => c.entry.item.id === owner.item.id)!.entry;
    owner.deliverySteps = original.deliverySteps!.map(rule => ({
      ...rule, state: 'satisfied', reasons: [], nextAction: 'Complete',
    }));
    const number = index ? 55849 : 124;
    const repo = owner.item.description!.repository!;
    owner.delivery = { localWorkComplete: true, requirements: [
      { repo, repoId: index ? '3' : '2', number, condition: 'merge', outcome: 'satisfied', reason: 'Merged into main' },
    ] };
    return pr(owner.item.id, number, owner.item.title,
      { repo, repoId: index ? '3' : '2', state: 'merged' });
  });
  return example([fix, bump], prs);
}

const parallel = example([
  task('contract', 'Agree on a storage format', { stage: 'Verified' }),
  task('reader', 'Read saved data', { needs: ['contract'], stage: 'Working' }),
  task('writer', 'Write new data', { needs: ['contract'], stage: 'Working' }),
  task('roundtrip', 'Verify round trips', { needs: ['reader', 'writer'] }),
]);

const stacked = example([
  task('stack', 'Ship offline search', { stage: 'Waiting', note: 'Awaiting merge of #51',
    steps: [step({ type: 'pr', taskId: 'stack', repoId: '1', number: 52 },
      { type: 'pr', taskId: 'stack', repoId: '1', number: 51 }, 'Merge the index first')] }),
], [pr('stack', 51, 'Index local documents'), pr('stack', 52, 'Search the local index')]);

const onCall = example([
  task('triage', 'Triage startup crashes', { stage: 'Working' }),
], [pr('triage', 64, 'Guard the startup path', { links: [{ taskId: 'triage', condition: null }],
  fresh: false, state: 'unknown', checks: undefined,
  lastKnown: { state: 'open', checks: 'FAILURE', approvals: [], changesRequested: ['reviewer'] } })],
[{ repo, repoId: '1', number: 63, taskId: 'triage', taskIds: ['triage'], title: 'Crash on first run',
  labels: ['bug'], assignees: [], revision: 1, removed: false, afterCursor: 0, observedAt: at, fresh: true, state: 'open' }]);

const ship = task('ship', 'Publish both packages', { parent: 'train', stage: 'Waiting', note: 'Awaiting merge of #70' });
ship.npmLinks = ['@example/core', '@example/ui'].map(name => ({
  taskId: 'ship', name, version: '2.0.0', revision: 1, kind: 'delivery', removed: false,
  status: 'missing', checkedAt: at, nextCheckAt: at + 900000, integrity: null,
}));
ship.deliverySteps = ship.npmLinks.map(({ name, version }) => step(
  { type: 'npm', taskId: 'ship', name, version },
  { type: 'pr', taskId: 'ship', repoId: '1', number: 70 }, 'Wait for the shared merge',
));
const releaseTrain = example([
  task('train', 'Coordinate the release'),
  ship,
  task('notes', 'Prepare release notes', { parent: 'train', stage: 'Working' }),
  task('announce', 'Announce the release', { parent: 'train', needs: ['ship', 'notes'] }),
], [pr('ship', 70, 'Enable the feature for everyone', {
  links: [{ taskId: 'ship', condition: 'merge' }, { taskId: 'notes', condition: null }],
})]);

// Each package owns its own gate on the same PR. Neither release waits on
// its sibling. In mixed, only the format decision gates the entire task.
function releaseAfterMerge(entry: Entry, name: string, version: string, number: number) {
  const taskId = entry.item.id;
  entry.npmLinks = [{ taskId, name, version, revision: 1, kind: 'delivery', removed: false,
    status: 'missing', checkedAt: at, nextCheckAt: at + 900000, integrity: null }];
  entry.deliverySteps = [step({ type: 'npm', taskId, name, version },
    { type: 'pr', taskId, repoId: '1', number }, 'Wait for #' + number + ' to merge')];
  return entry;
}

const packages = ['core', 'ui'].map(id => releaseAfterMerge(
  task(id, id === 'core' ? 'Release Core' : 'Release UI', {
    parent: 'storage', stage: 'Waiting', note: 'Awaiting merge of #70',
  }), '@acme/' + id, '2.0.0', 70));
const shared = example([task('storage', 'Ship the storage packages'), ...packages], [
  pr('core', 70, 'Add the shared storage interface', {
    links: packages.map(({ item }) => ({ taskId: item.id, condition: 'merge' })),
  }),
]);

const mixed = example([
  task('format', 'Agree on the error format', { stage: 'Working' }),
  releaseAfterMerge(task('cli', 'Update the CLI', {
    needs: ['format'], repository: 'acme/cli', stage: 'Waiting', note: 'Needs the format decision',
    checklist: [['Apply format', false], ['Test timeouts', false]],
  }), '@acme/cli', '0.27.1', 124),
], [pr('cli', 124, 'Format provider errors', {
  repo: 'acme/cli', state: 'draft', checks: 'PENDING', approvals: [], changesRequested: [],
})]);

function largeProject() {
  const entries = [task('project', 'Upgrade platform services')];
  for (let i = 0; i < 10; i++) {
    const group = 'phase-' + i;
    entries.push(task(group, 'Phase ' + (i + 1), { parent: 'project' }));
    for (let j = 0; j < (i === 0 ? 18 : 19); j++) {
      const id = group + '-' + j;
      entries.push(task(id, 'Upgrade service ' + (j + 1), {
        parent: group, needs: j < 2 ? [] : [group + '-' + (j - 2)],
      }));
    }
  }
  return example(entries);
}

export const sourceExamples: Record<string, Example> = { fix, reviewTools, completedTools: completedTools(), parallel, stacked, onCall, releaseTrain, shared, mixed, large: largeProject() };
export const examples: Record<string, DisplayGraph> = Object.fromEntries(
  Object.entries(sourceExamples).map(([key, { cards, external }]) => [key, projectGraph(cards, external)]),
);

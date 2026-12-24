import type { Item } from './planning.js';

export type LlpReference = {
  number: string;
  title: string;
  url: string;
  sourceId: string;
  section?: string;
};

// Pinned to known documents. Never resolve arbitrary user-supplied links over the network.
const directory = 'https://github.com/chrfalch/ledger/blob/main/llp/';
const catalogue: Record<string, string> = {
  '0000-ledger-architecture.explainer.md': 'Ledger architecture',
  '0001-ledger-workflow.plan.md': 'Ledger workflow',
  '0002-test-suite-design.rfc.md': 'Test suite design',
  '0003-task-server.decision.md': 'Task server',
  '0004-task-start.decision.md': 'One way to start a task',
  '0005-subtask-delivery.decision.md': 'How a split task ships',
  '0006-model-registry.decision.md': 'One model registry',
  '0007-account-pool.decision.md': 'A pool of Claude accounts',
  '0008-message-board.rfc.md': 'A message board for Ledger machines and threads',
  '0009-ledger-v2.rfc.md': 'Ledger v2',
  '0010-ledger-v2-vision.explainer.md': 'Ledger v2 — Vision and working model',
  '0011-ledger-v2-implementation.plan.md': 'Ledger v2 development and qualification',
  '0012-agent-owned-execution.decision.md': 'Agents execute work and Ledger coordinates it',
  '0013-space-hierarchy.decision.md': 'Organise spaces as a tree',
  '0014-actionable-attention.decision.md': 'Actionable attention',
  '0015-npm-releases.plan.md': 'npm releases as delivery requirements',
  '0016-task-llp-references.decision.md': 'Trace tasks to their plans and decisions',
  '0017-automatic-completion.decision.md': 'Verify work when its requirements are met',
  '0018-delivery-prerequisites.decision.md': 'Prerequisites for pull requests and releases',
  '0019-display-graph.decision.md': 'Separate the display graph from task state',
  '0020-repeatable-tasks.decision.md': 'Repeatable tasks',
  '0021-on-call-rounds.plan.md': 'On-call rounds and review history',
  '0022-task-images.decision.md': 'Images on tasks',
  '0023-dispatched-actions.decision.md': 'Actions that Ledger dispatches to agents',
  '0024-t3-dispatch-adapter.decision.md': 'The T3 dispatch adapter',
  '0025-cli-dispatch-adapter.decision.md': 'The CLI dispatch adapter',
  '0026-dispatch-on-the-canvas.decision.md': 'Dispatched actions on the canvas'
};

export function parseLlp(url: string, sourceId: string): LlpReference | undefined {
  if (!url.startsWith(directory)) return;
  const [file, section, extra] = url.slice(directory.length).split('#');
  if (!Object.hasOwn(catalogue, file) || extra !== undefined) return;
  if (section !== undefined && !/^[\p{L}\p{N}_.-]+$/u.test(section)) return;
  return { number: file.slice(0, 4), title: catalogue[file], url, sourceId, ...(section && { section }) };
}

export function missingLlps(item: Item, refs: LlpReference[]): string[] {
  const text = [item.title, item.description?.context, item.description?.goal, item.description?.acceptanceCriteria];
  const missing = new Set<string>();
  for (const field of text) {
    for (const match of field?.matchAll(/\bLLPs?\s+(\d{4}\b(?:\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)\d{4}\b)*)/gi) ?? []) {
      for (const number of match[1].match(/\d{4}/g)!) missing.add(number);
    }
  }
  for (const ref of refs) missing.delete(ref.number);
  return [...missing];
}

// One cache per read. Follow only ancestors returned by the space-scoped lookup.
// Use an iterative walk so a long task chain cannot exhaust the JS stack.
export function llpResolver(placed: (id: string) => Item | undefined) {
  const cache = new Map<string, LlpReference[]>();
  return (item: Item): { llps?: LlpReference[]; missingLlps?: string[] } => {
    if (item.kind !== 'task') return {};
    const chain: Item[] = [];
    const seen = new Set<string>();
    let current: Item | undefined = item;
    while (current?.kind === 'task' && !cache.has(current.id) && !seen.has(current.id)) {
      seen.add(current.id);
      chain.push(current);
      current = current.parentId ? placed(current.parentId) : undefined;
    }
    const cycle = current && seen.has(current.id);
    let refs = (current && cache.get(current.id)) ?? [];
    for (const source of chain.reverse()) {
      const direct: LlpReference[] = [];
      for (const url of new Set(source.description?.links)) {
        const ref = parseLlp(url, source.id);
        if (ref) direct.push(ref);
      }
      if (cycle) refs = direct;
      else if (direct.length) {
        const overridden = new Set(direct.map(ref => ref.number));
        refs = [...direct, ...refs.filter(ref => !overridden.has(ref.number))];
      }
      if (!cycle) cache.set(source.id, refs);
    }
    const missing = missingLlps(item, refs);
    return { ...(refs.length && { llps: refs }), ...(missing.length && { missingLlps: missing }) };
  };
}

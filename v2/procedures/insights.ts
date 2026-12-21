import type { SpaceView } from '../core/planning.js';
import type { Blueprint, Definition, Insight, Run } from './types.js';

// Compare against each run's original bound plan. Inputs, edited text, answers
// and notes must never become suggested instructions or appear in the summary.
export function insights(definition: Definition, runs: Run[], entries: SpaceView['entries']): Insight[] {
  if (definition.retired || runs.length < 2) return [];
  return [
    ...patterns(
      runs.filter(
        (r) =>
          r.definitionId === definition.id &&
          r.spaceId === definition.spaceId &&
          r.version === definition.version,
      ),
      entries,
    ).values(),
  ]
    .filter((p) => p.ids.size >= 2)
    .sort((a, b) => b.ids.size - a.ids.size)
    .map(({ key, summary, ids }) => ({
      key,
      summary: summary + ' in ' + ids.size + ' runs',
      runIds: [...ids],
    }));
}

export function patterns(runs: Run[], entries: SpaceView['entries']) {
  const live = new Map(
    entries.filter((e) => e.placement.spaceId === runs[0]?.spaceId).map((e) => [e.item.id, e]),
  );
  const patterns = new Map<string, { key: string; summary: string; ids: Set<string> }>();
  for (const run of runs) {
    if (run.stage === 'Removed' || !live.has(run.taskId)) continue;
    const tasks = new Map(Object.entries(run.keys).map(([id, key]) => [key, id]));
    function visit(node: Blueprint, parentId?: string) {
      const id = tasks.get(node.key);
      const entry = id && live.get(id);
      if (!entry || entry.item.parentId !== parentId) return;
      function record(summary: string, value = '') {
        const signature = JSON.stringify([node.key, summary, value]);
        const pattern = patterns.get(signature) ?? { key: node.key, summary, ids: new Set<string>() };
        pattern.ids.add(run.id);
        patterns.set(signature, pattern);
      }
      if (entry.stepState?.status === 'skipped') {
        // A skipped group also marks its children skipped. Count only the decision.
        if (entry.stepState.decision === 'skip') record('Step skipped');
        return;
      }
      const { item } = entry;
      if (item.title !== node.title) record('Same title change', item.title);
      const fields = { context: 'context', goal: 'goal', acceptanceCriteria: 'acceptance criteria' } as const;
      for (const name of Object.keys(fields) as (keyof typeof fields)[]) {
        const value = item.description?.[name] ?? '';
        if (value !== (node.description?.[name] ?? '')) record('Same change to ' + fields[name], value);
      }
      const rows = entry.rows ?? [];
      const longer = rows.filter((r) => !r.promoted).length > (node.rows?.length ?? 0);
      for (const row of rows) {
        if (row.promoted && row.childId && !Object.hasOwn(run.keys, row.childId)) {
          const child = live.get(row.childId);
          if (child?.item.parentId === id && !child.workflowRun)
            record('Same extra child step added', child.item.title);
        } else if (longer && !row.promoted && !node.rows?.some((r) => r.title === row.title)) {
          record('Same extra checklist item added', row.title);
        }
      }
      for (const child of node.children ?? []) visit(child, id);
    }
    visit(run.plan);
  }

  return patterns;
}

// A dismissal covers the evidence that existed for the edited steps.
// Ignore unrelated questions, and surface a pattern again on a new run.
export function editedKeys(before: Blueprint, after: Blueprint) {
  function index(plan: Blueprint) {
    const result = new Map<string, string>();
    function visit({ children, ...node }: Blueprint) {
      result.set(node.key, JSON.stringify({ ...node, children: children?.map((c) => c.key) }));
      children?.forEach(visit);
    }
    visit(plan);
    return result;
  }
  const original = index(before),
    next = index(after);
  return new Set([...original.keys()].filter((k) => original.get(k) !== next.get(k)));
}

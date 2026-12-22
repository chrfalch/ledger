import { displayStage } from '../core/parent-progress.js';
import type { PlanningStore } from '../core/planning.js';

export type NextStep = { taskId: string; title: string; stage: string; waiting?: string };

// The steps of one run that can move now, in tree order. A step that waits for a
// decision or approval says so. This is a reading aid and grants nothing.
export function nextSteps(store: PlanningStore, space: string, root: string,
  observe?: Parameters<PlanningStore['workflowEntries']>[2]): NextStep[] {
  const entries = new Map(store.workflowEntries(space, [root], observe).map(e => [e.item.id, e]));
  const steps: NextStep[] = [];
  function visit(id: string) {
    const entry = entries.get(id);
    if (!entry || entry.missingDependency) return;
    const met = (entry.dependencyIds ?? []).every(target => {
      const other = entries.get(target);
      return other && ['Verified', 'Skipped'].includes(displayStage(other) ?? '');
    });
    if (!met || entry.stepState?.status === 'skipped') return;
    const children = entry.rows?.filter(row => row.promoted) ?? [];
    if (children.length && (!entry.stepState || entry.stepState.status === 'ready')) {
      for (const row of children) if (row.childId) visit(row.childId);
      return;
    }
    const stage = displayStage(entry) ?? 'Planned';
    if (!['Planned', 'Working', 'Waiting'].includes(stage)) return;
    steps.push({ taskId: id, title: entry.item.title.slice(0, 200), stage,
      ...(entry.stepState && entry.stepState.status !== 'ready' && { waiting: entry.stepState.reason.slice(0, 300) }) });
  }
  visit(root);
  return steps.slice(0, 20);
}

import type { SpaceView, WorkerActivity } from '../core/planning.js';
import { displayStage, readyForVerification } from '../core/parent-progress.js';

export function parallelActivity(entries: SpaceView['entries'], workers: WorkerActivity[] = [], now = Date.now()) {
  const active = new Map(workers.filter(w => w.until > now).map(w => [w.id, w]));
  const groups = new Map<string, { runs: Set<string>; working: number; waiting: number }>();
  for (const entry of entries) {
    const { id, parentId } = entry.item;
    const stage = displayStage(entry);
    if (stage && stage !== 'Working') active.delete(id);
    if (!parentId) continue;
    const group = groups.get(parentId) ?? { runs: new Set<string>(), working: 0, waiting: 0 };
    const worker = active.get(id);
    if (worker) group.runs.add(worker.run);
    else if (stage === 'Working') group.working++;
    else if (stage === 'Waiting' && !readyForVerification(entry)) group.waiting++;
    groups.set(parentId, group);
  }
  const summaries = new Map<string, string>();
  for (const [id, { runs, working, waiting }] of groups) {
    const text = [
      runs.size > 1 ? runs.size + ' in parallel' : runs.size ? '1 active' : '',
      working ? working + ' working' : '',
      waiting ? waiting + ' waiting' : '',
    ].filter(Boolean).join(' · ');
    if (text) summaries.set(id, text);
  }
  return { active, summaries };
}

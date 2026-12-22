import type { SpaceView } from '../core/planning.js';
import { displayStage } from '../core/parent-progress.js';
import { stateLabel } from './delivery.js';
import type { ExternalNode } from './flowContent.js';

type Entry = SpaceView['entries'][number];
export type RunRow = {
  id: string; name: string; head?: string; startedAt: string; state: string; stage: string;
  needs?: 'Approval' | 'Decision'; superseded?: boolean; progress?: string;
  // Every task in the run, so its badges and activity can show on the row.
  tasks: string[];
};
export type RunList = { current: RunRow[]; older: RunRow[]; open: boolean };
export type DisplayEntry = Entry & { runs?: RunList };
export type RunPlace = { owner: string; root: string };
type Tasks = ReadonlyMap<string, Entry>;

const closed = new Set(['Archived', 'Abandoned', 'Skipped']);
const label = 22, toggle = 32, gap = 8;
// The extra facts take a second line. Never cut them off.
export const tallRow = (run: RunRow) => !!run.needs || !!run.superseded;
const height = (list: RunRow[]) => list.reduce((sum, run) => sum + (tallRow(run) ? 66 : 50), 0);
export const runsHeight = ({ runs }: DisplayEntry) => !runs ? 0 : label + gap + height(runs.current) +
  (runs.older.length ? toggle + (runs.open ? Math.min(200, height(runs.older)) : 0) : 0);

// Only an operator can answer these, and only once earlier work is done.
export function needsOperator(entry: Entry, byId: Tasks): RunRow['needs'] {
  const { stepState: state, item: { step } } = entry;
  if (!state || !step || entry.missingDependency) return;
  const stage = displayStage(entry);
  if (stage === 'Verified' || closed.has(stage ?? '')) return;
  if (entry.dependencyIds?.some(id => {
    const other = byId.get(id)?.completion?.stage;
    return other !== 'Verified' && other !== 'Skipped';
  })) return;
  if (state.status === 'pending') return step.decider === 'operator' ? 'Decision' : undefined;
  if (state.status === 'waiting' && state.approval !== 'declined' && state.available?.includes('approve')) return 'Approval';
}

// Where a task of a listed run appears on the board.
export function runPlace(id: string, byId: Tasks): RunPlace | undefined {
  const seen = new Set<string>();
  for (let at = byId.get(id); at && !seen.has(at.item.id); at = byId.get(at.item.parentId ?? '')) {
    seen.add(at.item.id);
    const owner = at.run?.owner;
    if (owner) return !at.item.parentId && byId.has(owner) ? { owner, root: at.item.id } : undefined;
  }
}

function progressText({ childrenProgress: progress }: Entry) {
  if (!progress?.total) return;
  const { verified, skipped = 0, total } = progress;
  if (verified === total) return 'all ' + total + ' done';
  // A skipped step needs no work, so it only matters in the final result.
  return verified + skipped === total ? verified + ' done, ' + skipped + ' skipped' : verified + ' of ' + (total - skipped) + ' done';
}

export function runDate(startedAt: string, now = new Date()) {
  const date = new Date(startedAt);
  return date.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    ...(date.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
}

// Display copies only. The saved parent, placement, progress and links stay as
// they are, so a listed run never becomes a subtask or a completion gate.
// `keep` names a focused task. Its run shows as cards, inside its owner.
// @ref LLP 0020#runs-as-rows
export function runRows(entries: Entry[], options: { open?: ReadonlySet<string>; keep?: string } = {}): {
  entries: DisplayEntry[]; all: Entry[]; places: ReadonlyMap<string, RunPlace>;
} {
  const places = new Map<string, RunPlace>();
  if (!entries.some(e => e.run?.owner)) return { entries, all: entries, places };
  const byId = new Map(entries.map(e => [e.item.id, e]));
  const parents = new Map<string, string>();
  const tasks = new Map<string, string[]>();
  for (const { item: { id } } of entries) {
    const place = runPlace(id, byId);
    // An owner inside a run would disappear with it.
    if (!place || runPlace(place.owner, byId)) continue;
    parents.set(place.root, place.owner);
    places.set(id, place);
    tasks.set(place.root, [...tasks.get(place.root) ?? [], id]);
  }
  const kept = options.keep && places.get(options.keep)?.root;
  if (kept) {
    for (const id of tasks.get(kept)!) places.delete(id);
    tasks.delete(kept);
  }
  const lists = new Map<string, { row: RunRow; subject: string; finished: boolean }[]>();
  for (const [id, ids] of tasks) {
    const root = byId.get(id)!;
    const { run, reviewSubject: review } = root;
    const stage = displayStage(root) ?? 'Planned';
    const stopped = closed.has(stage);
    const needs = stopped ? undefined : ids.map(task => needsOperator(byId.get(task)!, byId)).find(Boolean);
    const list = lists.get(run!.owner!) ?? [];
    const shared = root.item.title === byId.get(run!.owner!)!.item.title;
    list.push({
      row: { id, tasks: ids, startedAt: run!.startedAt, stage, state: stateLabel(root), needs,
        name: review ? 'Review' : shared ? run!.machine ?? 'Run' : root.item.title,
        head: review?.head, superseded: review?.superseded, progress: progressText(root) },
      subject: run!.machine?.toLowerCase() ?? '',
      finished: stopped || (!needs && stage === 'Verified' && review?.terminal !== false && ids.every(task => {
        const entry = byId.get(task)!;
        const state = displayStage(entry) ?? '';
        return (state === 'Verified' || closed.has(state)) && !entry.childrenProgress?.incomplete;
      })),
    });
    lists.set(run!.owner!, list);
  }
  const runs = new Map<string, RunList>();
  for (const [id, list] of lists) {
    list.sort((a, b) => b.row.startedAt.localeCompare(a.row.startedAt) || a.row.id.localeCompare(b.row.id));
    // Keep the latest result for each machine or PR in view.
    const seen = new Set<string>();
    const current: RunRow[] = [], older: RunRow[] = [];
    for (const { row, subject, finished } of list) {
      (finished && seen.has(subject) ? older : current).push(row);
      seen.add(subject);
    }
    runs.set(id, { current, older, open: options.open?.has(id) ?? false });
  }
  const all = entries.map(entry => {
    const parentId = parents.get(entry.item.id);
    return parentId ? { ...entry, item: { ...entry.item, parentId } } : entry;
  });
  return { all, places, entries: all.filter(e => !places.has(e.item.id)).map(entry => {
    const list = runs.get(entry.item.id);
    return list ? { ...entry, runs: list } : entry;
  }) };
}

// A listed run keeps its settled links in the panel. An open PR or release
// that no other card shows stays on the board, beside the run's owner.
export function boardResources(nodes: ExternalNode[], places: ReadonlyMap<string, RunPlace>) {
  if (!places.size) return nodes;
  return nodes.filter(node => {
    if (node.links.some(link => !places.has(link.taskId))) return true;
    if ('npm' in node) return node.npm.status !== 'published' && node.links.some(link => link.condition);
    if (node.issue) return node.state !== 'closed';
    return !((node.fresh && (node.state === 'merged' || node.state === 'closed')) || node.lastKnown?.state === 'merged');
  });
}

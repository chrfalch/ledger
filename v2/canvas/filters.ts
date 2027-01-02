import type { RunPlace } from './runRows.js';
import type { SpaceView } from '../core/planning.js';
import { cardStates, defaultStates } from '../core/preferences.js';

type Entry = SpaceView['entries'][number];
export type StateFilter = readonly (typeof cardStates[number])[];

const done: StateFilter = ['verified', 'skipped'];
/** The filters that are a set of states. "Needs me" is not one: the inbox says which tasks need the operator. */
export const quickFilters: { name: string; states: StateFilter }[] = [
  { name: 'Active', states: defaultStates.filter(state => !done.includes(state)) },
  { name: 'Done', states: done },
  { name: 'Everything', states: cardStates },
];

const same = (a: StateFilter, b: StateFilter) => a.length === b.length && a.every(state => b.includes(state));
export const isDefault = (filter: StateFilter) => same(filter, defaultStates);
export const quickFilter = (filter: StateFilter) => quickFilters.find(({ states }) => same(filter, states))?.name;

/** The tasks that the inbox lists or names for one space. A shared task can ask in another one only. */
export const neededIn = (needs: { space: string; task: string; also?: { task: string }[] }[], space: string) =>
  needs.filter(row => row.space === space).flatMap(row => [row, ...row.also ?? []]).map(row => row.task);

/** Each task with its parents and, for a run, its owner. A folded card shows what is inside it. */
export function carriers(tasks: Iterable<string>, entries: Entry[] = []) {
  const carried = new Map<string, string[]>();
  const byId = new Map(entries.map(e => [e.item.id, e]));
  for (const task of tasks) {
    let current: string | undefined = task;
    while (current && byId.has(current)) {
      carried.set(current, [...carried.get(current) ?? [], task]);
      // A run without a parent is listed on its owner.
      const entry: Entry | undefined = byId.get(current);
      current = entry?.item.parentId ?? entry?.run?.owner;
    }
  }
  return carried;
}

/** Whether a card itself stands for one of the tasks it carries: its own, a listed run, or one folded into it. */
export const standsFor = (id: string, tasks: string[] | undefined, places: ReadonlyMap<string, RunPlace>, folded: boolean) =>
  !!tasks && (folded || tasks.some(task => task === id || places.get(task)?.owner === id));

// Whether "Needs me" is on, for this tab and space only. The saved states stay as they are.
const key = (space: string) => 'ledger.v2.needs-me:' + space;
export function readNeedsMe(space: string) {
  try { return sessionStorage.getItem(key(space)) !== null; } catch { return false; }
}
export function saveNeedsMe(space: string, on: boolean) {
  try { if (on) sessionStorage.setItem(key(space), '1'); else sessionStorage.removeItem(key(space)); } catch { /* Not remembered. */ }
}

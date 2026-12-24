import { recognise } from '../canvas/addInput.js';
import { stateLabel } from '../canvas/delivery.js';
import type { SpaceView } from '../core/planning.js';

export type IndexedTask = {
  id: string; kind: 'idea' | 'task'; title: string; revision: number;
  /** Progress belongs to a space, so a shared task can have another state in each. No state means it is not known here. */
  places: { space: string; state?: string }[];
  /** Subtasks without a card of their own. */
  rows?: string[];
  /** Keys of its pull requests, issues, releases and links. */
  has?: string[];
};
/** `stale` is what was seen last, not what is known now. */
export type IndexedReference = { ref: string; title?: string; state?: string; stale?: true };
export type SearchIndex = { tasks: IndexedTask[]; pulls: IndexedReference[]; issues: IndexedReference[] };

// A link can hold a secret, so the index has only a hash of it (cyrb53).
export function linkKey(link: string) {
  const text = (URL.parse(link)?.href ?? link).replace(/\/$/, '');
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 2654435761);
    b = Math.imul(b ^ text.charCodeAt(i), 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 'link:' + (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/** How a task holds this text, when the text is a reference and not words. */
export function referenceKey(text: string) {
  const found = recognise(text);
  if ('repo' in found) return { type: found.type, key: found.repo + '#' + found.number };
  if (found.type === 'package' && found.version) return { type: found.type, key: 'npm:' + found.name + '@' + found.version };
  return URL.canParse(text) && (found.type === 'link' || found.type === 'package') ? { type: 'link' as const, key: linkKey(text) } : undefined;
}

/** `visible` names the tasks whose details this view has. A folded branch hides them. */
export function indexView({ space, entries, prNodes = [], issueNodes = [] }: SpaceView, visible?: ReadonlySet<string>): SearchIndex {
  const has = new Map(entries.map(({ item }) => [item.id, new Set<string>()]));
  const pulls = new Map<string, IndexedReference>();
  const issues = new Map<string, IndexedReference>();
  for (const { repo, number, title, state, fresh, lastKnown, links } of prNodes) {
    const ref = repo.toLowerCase() + '#' + number;
    const seen = fresh ? state : lastKnown?.state;
    pulls.set(ref, { ref, title, ...(seen && seen !== 'unknown' && { state: seen, ...(!fresh && { stale: true }) }) });
    for (const { taskId } of links) has.get(taskId)?.add(ref);
  }
  for (const { repo, number, title, state, fresh, taskIds } of issueNodes) {
    const ref = repo.toLowerCase() + '#' + number;
    issues.set(ref, { ref, title, ...(state !== 'unknown' && { state, ...(!fresh && { stale: true }) }) });
    for (const id of taskIds) has.get(id)?.add(ref);
  }
  return {
    tasks: entries.map(entry => {
      const { item: { id, kind, title, revision, description }, rows = [], npmLinks = [] } = entry;
      const keys = has.get(id)!;
      for (const { name, version } of npmLinks) keys.add('npm:' + name + '@' + version);
      for (const link of [...description?.links ?? [], description?.pullRequest, ...rows.map(row => row.link)]) {
        const found = link && referenceKey(link);
        if (!found) continue;
        keys.add(found.key);
        const known = found.type === 'pull' ? pulls : found.type === 'issue' ? issues : undefined;
        if (known && !known.has(found.key)) known.set(found.key, { ref: found.key });
      }
      const own = rows.filter(row => !row.promoted).map(row => row.title);
      const known = kind === 'idea' || !visible || visible.has(id);
      return { id, kind, title, revision, places: [{ space: space.id, ...(known && { state: kind === 'idea' ? 'Idea' : stateLabel(entry) }) }],
        ...(own.length && { rows: own }), ...(keys.size && { has: [...keys] }) };
    }),
    pulls: [...pulls.values()], issues: [...issues.values()],
  };
}

/** One entry for a task that several spaces show. */
export function mergeIndexes(parts: SearchIndex[]): SearchIndex {
  const tasks = new Map<string, IndexedTask>();
  const pulls = new Map<string, IndexedReference>();
  const issues = new Map<string, IndexedReference>();
  for (const part of parts) {
    for (const task of part.tasks) {
      const known = tasks.get(task.id);
      const has = new Set([...known?.has ?? [], ...task.has ?? []]);
      tasks.set(task.id, known ? { ...known, places: [...known.places, ...task.places], ...(has.size && { has: [...has] }) } : task);
    }
    // A plain link knows less than a followed pull request.
    for (const [all, found] of [[pulls, part.pulls], [issues, part.issues]] as const)
      for (const one of found) if (!all.get(one.ref)?.state) all.set(one.ref, { ...all.get(one.ref), ...one });
  }
  return { tasks: [...tasks.values()], pulls: [...pulls.values()], issues: [...issues.values()] };
}

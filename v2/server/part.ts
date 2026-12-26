import type { SpaceView } from '../core/planning.js';

const route = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\?(?:(tasks)=((?:[a-zA-Z0-9_-]{1,128}(?:,[a-zA-Z0-9_-]{1,128}){0,49})?)|(tree)=([a-zA-Z0-9_-]{1,128})|(find)=([^&#]+))$/;
type Part = { space: string; kind: 'tasks' | 'tree' | 'find'; value: string };

/** One of `?tasks=ID,ID`, `?tree=ID` or `?find=TEXT` on the address of a space. */
export function partRoute(path: string): Part | undefined {
  const match = route.exec(path);
  if (!match) return;
  const [, space, tasks, ids, , root, , text] = match;
  if (tasks) return { space, kind: 'tasks', value: ids };
  if (root) return { space, kind: 'tree', value: root };
  try { return { space, kind: 'find', value: decodeURIComponent(text) }; } catch { return; }
}

/**
 * The entries that an agent read prints, unchanged and in the order of the full
 * view. Fields such as completion, inherited references and folds depend on
 * other tasks, so the caller builds the whole view and only this part is sent.
 * An entry that the view lacks is left out, which the client reports as before.
 */
export function viewPart({ space, entries }: SpaceView, { kind, value }: Part) {
  if (kind === 'find') {
    const query = value.trim().toLowerCase();
    const matches = entries.filter(({ item }) => [item.id, item.title].some(text => text.toLowerCase().includes(query)));
    return { space, total: matches.length, entries: matches.slice(0, 20) };
  }
  const ids = new Set(kind === 'tasks' ? value.split(',') : [value]);
  if (kind === 'tree') {
    const children = new Map<string, string[]>();
    for (const { item: { id, parentId } } of entries) if (parentId) {
      if (!children.has(parentId)) children.set(parentId, []);
      children.get(parentId)!.push(id);
    }
    for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child);
  }
  return { space, entries: entries.filter(entry => ids.has(entry.item.id)) };
}

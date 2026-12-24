// The tasks the operator opened last, in this browser only.
const key = 'ledger.v2.recent';
export type Recent = { id: string; space: string; title: string };

export function recentTasks(): Recent[] {
  try {
    const found: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(found) ? found.filter(one => one && ['id', 'space', 'title'].every(field => typeof one[field] === 'string')) : [];
  } catch { return []; }
}

const store = (tasks: Recent[]) => { try { localStorage.setItem(key, JSON.stringify(tasks)); } catch { /* Not remembered. */ } };
export const rememberTask = (task: Recent) => store([task, ...recentTasks().filter(other => other.id !== task.id)].slice(0, 12));
export const forgetTasks = (gone: string[]) => store(recentTasks().filter(task => !gone.includes(task.id)));

// The spaces the operator was in last. Before the first note of one, the tasks above say where they were.
const spaceKey = 'ledger.v2.recent-spaces';
export function recentSpaces(): string[] {
  let found: unknown;
  try { found = JSON.parse(localStorage.getItem(spaceKey) ?? '[]'); } catch { /* Not remembered. */ }
  const ids = Array.isArray(found) ? found.filter(id => typeof id === 'string') : [];
  return [...new Set([...ids, ...recentTasks().map(task => task.space)])];
}
export function rememberSpace(id: string) {
  const next = [id, ...recentSpaces().filter(other => other !== id)].slice(0, 12);
  try { localStorage.setItem(spaceKey, JSON.stringify(next)); } catch { /* Not remembered. */ }
}

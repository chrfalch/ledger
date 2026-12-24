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

import { canvasSession } from './navigation.js';

// Text that is not on the server yet. Every tab keeps its own copy, so two tabs
// never overwrite each other. A closed tab leaves its copy for the next one.
const prefix = (name: string) => 'ledger.v2.' + name + '.';
let session: string | undefined;
void canvasSession.then(id => { session = id; });

/** False when this browser could not keep it. */
export function keep(name: string, value: unknown) {
  if (!session) return value === undefined;
  try {
    if (value === undefined) localStorage.removeItem(prefix(name) + session);
    else localStorage.setItem(prefix(name) + session, JSON.stringify(value));
    return true;
  } catch { return false; }
}

const parse = (key: string) => {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; }
};
export const kept = <T>(name: string): T | undefined => session && parse(prefix(name) + session) || undefined;

/** Offers this tab's copy, then those of closed tabs. `take` keeps what it accepts. */
export async function recover<T>(name: string, take: (value: T) => boolean) {
  const own = prefix(name) + await canvasSession;
  const adopt = async () => {
    const open = navigator.locks ? (await navigator.locks.query()).held?.map(lock => prefix(name) + lock.name?.replace('ledger.canvas.', '')) ?? [] : [];
    let keys: string[];
    try { keys = Object.keys(localStorage).filter(key => key.startsWith(prefix(name)) && (key === own || !open.includes(key))); }
    catch { return; /* Storage disabled. */ }
    for (const key of keys.sort((a, b) => Number(b === own) - Number(a === own))) {
      const value = parse(key);
      if ((value === null || take(value)) && key !== own) localStorage.removeItem(key);
    }
  };
  await (navigator.locks ? navigator.locks.request('ledger.drafts', adopt) : adopt());
}

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Detail, Receipt } from '../server/changes.js';
import type { SpaceView } from '../core/planning.js';
import './changes.css';

type Group = { space: string; items: Receipt[] };
type Snapshot = { spaces: Group[]; details: Detail[] };
const Context = createContext<{
  spaces: Group[]; marked: Set<string>; failed: boolean;
  clear: (group: Group) => Promise<void>;
}>({ spaces: [], marked: new Set(), failed: false, clear: async () => {} });
export const useChanges = () => useContext(Context);

async function load(path: string, signal: AbortSignal): Promise<Snapshot> {
  const res = await fetch('/api/changes' + path, {
    cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (!res.ok) throw Error();
  const value = await res.json();
  if (!Array.isArray(value?.spaces) || !Array.isArray(value?.details)) throw Error();
  return value;
}

export function ChangeProvider({ view, children }: { view?: SpaceView; children: ReactNode }) {
  const [spaces, setSpaces] = useState<Group[]>([]);
  const [failed, setFailed] = useState(false);
  const [epoch, refresh] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    let timer: number;
    async function poll() {
      try {
        if (!document.hidden) {
          const result = await load('', c.signal);
          if (!c.signal.aborted) {
            setSpaces(prev => JSON.stringify(prev) === JSON.stringify(result.spaces) ? prev : result.spaces);
            setFailed(false);
          }
        }
      } catch { if (!c.signal.aborted) setFailed(true); }
      if (!c.signal.aborted) timer = window.setTimeout(poll, 3000);
    }
    void poll();
    return () => { c.abort(); clearTimeout(timer); };
  }, [epoch, view?.space.id]);

  async function clear(group: Group) {
    const result = await fetch('/api/changes/seen', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
      body: JSON.stringify(group), signal: AbortSignal.timeout(10000),
    });
    if (!result.ok || !(await result.json())?.seen) throw Error();
    refresh(n => n + 1);
  }
  const marked = new Set<string>();
  const entries = new Map(view?.entries.map(e => [e.item.id,e]));
  for (const { task } of spaces.find(g => g.space === view?.space.id)?.items ?? []) {
    marked.add(task);
    let parent = entries.get(task)?.item.parentId;
    while (parent && entries.has(parent)) {
      const entry = entries.get(parent)!;
      if (entry.placement.folded) marked.add(parent);
      parent = entry.item.parentId;
    }
  }
  return <Context.Provider value={{ spaces, marked, failed, clear }}>{children}</Context.Provider>;
}

export function SpaceUpdates({ space, entries, visit }: {
  space: string; entries: SpaceView['entries']; visit: (task: string) => void;
}) {
  const { spaces, clear, failed } = useChanges();
  const group = spaces.find(g => g.space === space);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  if (failed) return <p role="status">Changes temporarily unavailable</p>;
  if (!group) return null;
  return <div className="space-updates">
    <button type="button" className="overlay-item" disabled={busy} onClick={async () => {
      setBusy(true);
      try { await clear(group); setError(false); } catch { setError(true); } finally { setBusy(false); }
    }}>Mark all as seen in this space</button>
    {error && <p role="alert">Could not mark changes seen.</p>}
    <details><summary>Changed tasks ({group.items.length})</summary>
      {group.items.map(({ task }) => <button key={task} type="button" className="overlay-item"
        onClick={() => visit(task)}>{entries.find(e => e.item.id === task)?.item.title ?? task}</button>)}
    </details>
  </div>;
}

export function WhatsNew({ space, task, automatic }: { space: string; task: string; automatic: boolean }) {
  const { clear } = useChanges();
  const firstClear = useRef(clear);
  const [page, setPage] = useState<Snapshot>();
  const [failed, setFailed] = useState(false);
  const [seen, setSeen] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    load('/' + space + '/' + task, c.signal).then(result => {
      if (!c.signal.aborted) setPage(result);
    }).catch(() => { if (!c.signal.aborted) setFailed(true); });
    return () => c.abort();
  }, [space, task, retry]);
  const group = page?.spaces[0];
  useEffect(() => {
    if (!automatic || !group) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (document.visibilityState === 'visible') void firstClear.current(group).then(() => setSeen(true), () => setFailed(true));
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [automatic, group]);
  if (!group && !failed) return null;
  return <section className="whats-new">
    <strong>What’s new</strong>
    {page?.details.map((entry,i) => <p key={i}>{entry.url ?
      <a href={entry.url} target="_blank" rel="noopener noreferrer">{entry.label}</a> :
      <b>{entry.label}</b>} · {entry.text}</p>)}
    {failed && <p role="alert">Could not {group ? 'mark changes seen' : 'load changes'}.</p>}
    {group && !seen && <button type="button" onClick={() => void clear(group).then(() => {
      setSeen(true); setFailed(false);
    }, () => setFailed(true))}>Mark as seen</button>}
    {!group && failed && <button onClick={() => { setFailed(false); setRetry(n => n + 1); }}>Retry</button>}
  </section>;
}

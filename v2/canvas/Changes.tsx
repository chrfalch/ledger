import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Detail, Receipt } from '../server/changes.js';
import type { SpaceView } from '../core/planning.js';
import './changes.css';

type Group = { space: string; items: Receipt[] };
type Snapshot = { spaces: Group[]; details: Detail[] };
const Context = createContext<{
  spaces: Group[]; marked: Map<string, string[]>; failed: boolean;
  clear: (group: Group) => Promise<void>;
}>({ spaces: [], marked: new Map(), failed: false, clear: async () => {} });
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
  const marked = new Map<string, string[]>();
  const entries = new Map(view?.entries.map(e => [e.item.id,e]));
  for (const { task } of spaces.find(g => g.space === view?.space.id)?.items ?? []) {
    let current: string | undefined = task;
    while (current && entries.has(current)) {
      const ids = marked.get(current) ?? [];
      ids.push(task);
      marked.set(current, ids);
      current = entries.get(current)?.item.parentId;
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

function ChildPreview({ space, task }: { space: string; task: string }) {
  const [summary, setSummary] = useState('');
  const receipt = useChanges().spaces.find(g => g.space === space)?.items.find(i => i.task === task);
  useEffect(() => {
    const c = new AbortController();
    load('/' + space + '/' + task, c.signal).then(({ details }) => {
      if (c.signal.aborted) return;
      const first = details[0];
      setSummary(first ? first.label + ' · ' + first.text + (details.length > 1 ? ' (+' + (details.length - 1) + ' more)' : '') : '');
    }).catch(() => { if (!c.signal.aborted) setSummary('Open task to retry'); });
    return () => c.abort();
  }, [space, task, receipt?.work, receipt?.pr]);
  return <small>{summary}</small>;
}

export function WhatsNew({ space, task, automatic, entries, visit }: {
  space: string; task: string; automatic: boolean;
  entries: SpaceView['entries']; visit: (task: string) => void;
}) {
  const { clear, marked } = useChanges();
  const children = marked.get(task)?.filter(id => id !== task) ?? [];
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
  if (!group && !failed && !children.length) return null;
  return <section className="whats-new">
    <strong>What’s new</strong>
    {page?.details.map((entry,i) => <p key={i}>{entry.url ?
      <a href={entry.url} target="_blank" rel="noopener noreferrer">{entry.label}</a> :
      <b>{entry.label}</b>} · {entry.text}</p>)}
    {children.length > 0 && <div className="changed-children">
      <p>Changes in {children.length} {children.length === 1 ? 'subtask' : 'subtasks'}</p>
      {children.map(id => <button key={id} type="button" onClick={() => visit(id)}>
        <span>{entries.find(e => e.item.id === id)?.item.title ?? id}<ChildPreview space={space} task={id} /></span><span aria-hidden="true">→</span>
      </button>)}
    </div>}
    {failed && <p role="alert">Could not {group ? 'mark changes seen' : 'load changes'}.</p>}
    {group && !seen && <button type="button" onClick={() => void clear(group).then(() => {
      setSeen(true); setFailed(false);
    }, () => setFailed(true))}>Mark as seen</button>}
    {!group && failed && <button onClick={() => { setFailed(false); setRetry(n => n + 1); }}>Retry</button>}
  </section>;
}

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { SpaceView } from '../core/planning.js';
import { Icon } from './icons';

const limit = 50;
type Selection = { revision: number; itemIds: string[] };
type Controls = {
  current?: Selection;
  pending: boolean;
  message?: string;
  toggle: (id: string) => void;
  select: (itemIds: string[]) => void;
};
const Context = createContext<Controls>({ pending: false, toggle: () => {}, select: () => {} });

async function requestSelection(path: string, controller: AbortController, write?: Selection): Promise<Selection | null> {
  const response = await fetch(path, {
    cache: 'no-store',
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    ...(write && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
      body: JSON.stringify(write),
    }),
  });
  if (write && response.status === 409) return null;
  if (!response.ok) throw new Error();
  const data = await response.json();
  if (!Number.isSafeInteger(data?.revision) || data.revision < 0) throw new Error();
  // Normalize the legacy empty and single-task shapes before editing the set.
  const ids = data.itemIds === undefined ? (data.itemId === null ? [] : [data.itemId]) : data.itemIds;
  if (!Array.isArray(ids) || ids.length > limit || new Set(ids).size !== ids.length ||
      !ids.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))) throw new Error();
  return { revision: data.revision, itemIds: ids };
}

export function AgentSelection({ spaceId, children }: { spaceId?: string; children: ReactNode }) {
  const path = spaceId && '/api/spaces/' + encodeURIComponent(spaceId) + '/agent-selection';
  const [state, setState] = useState<{ path?: string; current?: Selection; message?: string; pending: boolean }>({ path, pending: false });
  // Reset before rendering a different space without remounting the board.
  if (path !== state.path) setState({ path, pending: false });
  const request = useRef<AbortController | null>(null);
  const { current, pending } = state;
  const queued = useRef<string[]>([]);

  useEffect(() => {
    if (!path) return;
    async function poll() {
      if (!path || document.hidden || request.current) return;
      const controller = request.current = new AbortController();
      try {
        const next = await requestSelection(path, controller);
        if (next && !controller.signal.aborted) setState(old =>
          old.path === path && old.current?.revision === next.revision
            ? old : { path, current: next, pending: false });
      } catch {
        // Older servers may lack this endpoint. Preserve the last confirmed selection.
      } finally {
        if (request.current === controller) request.current = null;
      }
    }
    void poll();
    const timer = window.setInterval(poll, 2000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
      queued.current = [];
      request.current?.abort();
      request.current = null;
    };
  }, [path]);

  function toggle(id: string) {
    if (!current) {
      setState(old => ({ ...old, message: 'Selection unavailable. Try again.' }));
      return;
    }
    queued.current.push(id);
    if (!pending) void select(current.itemIds);
  }

  async function select(itemIds: string[]) {
    if (!path || !current || pending) return;
    request.current?.abort();
    const controller = request.current = new AbortController();
    setState({ path, current, pending: true });
    try {
      let next = current;
      do {
        for (const id of queued.current.splice(0)) {
          if (itemIds.includes(id)) itemIds = itemIds.filter(task => task !== id);
          else if (itemIds.length < limit) itemIds = [...itemIds, id];
          else {
            setState({ path, current: next, pending: false, message: 'Selection full. Remove a task first.' });
            return;
          }
        }
        const saved = await requestSelection(path, controller, { itemIds, revision: next.revision });
        if (controller.signal.aborted) return;
        if (!saved) {
          // Discard queued clicks on conflict. Never replace another client's selection.
          const latest = await requestSelection(path, controller);
          if (controller.signal.aborted) return;
          queued.current = [];
          setState({ path, current: latest ?? next, pending: false, message: 'Selection changed elsewhere. Check before retrying.' });
          return;
        }
        next = saved;
        itemIds = next.itemIds;
        setState({ path, current: next, pending: queued.current.length > 0 });
      } while (queued.current.length);
    } catch {
      if (!controller.signal.aborted) queued.current = [];
      if (!controller.signal.aborted) setState({ path, current, pending: false, message: 'Could not confirm selection. Try again.' });
    } finally {
      if (request.current === controller) request.current = null;
    }
  }
  return <Context.Provider value={{ ...state, select, toggle }}>{children}</Context.Provider>;
}

export function useAgentSelection(id: string) {
  const { current, toggle } = useContext(Context);
  return { selectionRevision: current?.revision, agentSelected: current?.itemIds.includes(id) ?? false, toggle: () => toggle(id) };
}

export function SelectForAgent({ id }: { id: string }) {
  const { current, pending, message, select } = useContext(Context);
  if (!current) return null;
  const { itemIds } = current;
  const selected = itemIds.includes(id);
  const full = !selected && itemIds.length >= limit;
  const label = itemIds.length > 1 ? 'Remove from agent selection' : 'Clear agent selection';
  return <>
    <button type="button" disabled={pending || full} data-selected={selected || undefined}
      title={full ? 'Selection full. Remove a task to select another.' :
        itemIds.length + ' of ' + limit + ' selected. Shift-click to toggle. Selection does not start work or grant access.'}
      onClick={() => select(selected ? itemIds.filter(task => task !== id) : [...itemIds, id])}>
      <Icon name="agent" />{selected ? label : 'Select for agent'}
    </button>
    <span role="status" className="toolbar-status">{message}</span>
  </>;
}

export function AgentBadge({ entries }: Pick<SpaceView, 'entries'>) {
  const { current, pending, select, message } = useContext(Context);
  const ids = current?.itemIds;
  if (!ids?.length) return message ? <div className="agent-badge" role="status">{message}</div> : null;
  const titles = new Map(entries.map(({ item }) => [item.id, item.title]));
  const title = ids.map(id => titles.get(id) ?? id).join('\n');
  const clearLabel = ids.length === 1 ? 'Clear agent selection' : 'Clear all selected tasks';
  return <div className="agent-badge">
    <strong>Agent</strong>
    <span role="status" title={title}>{ids.length === 1 ? title : ids.length + ' tasks selected'}</span>
    <button type="button" disabled={pending} aria-label={clearLabel} title={clearLabel}
      onClick={() => select([])}><Icon name="close" /></button>
    {message && <small role="status">{message}</small>}
  </div>;
}

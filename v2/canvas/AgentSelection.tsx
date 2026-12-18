import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { SpaceView } from '../core/planning.js';
import { Icon } from './icons';

type Selection = { revision: number; itemId: string | null };
type Controls = {
  current?: Selection;
  pending: boolean;
  message?: string;
  select: (itemId: string | null) => void;
};
const Context = createContext<Controls>({ pending: false, select: () => {} });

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
  if (!Number.isSafeInteger(data?.revision) || !(data.itemId === null || typeof data.itemId === 'string')) throw new Error();
  return data;
}

export function AgentSelection({ spaceId, children }: { spaceId?: string; children: ReactNode }) {
  const path = spaceId && '/api/spaces/' + encodeURIComponent(spaceId) + '/agent-selection';
  const [state, setState] = useState<{ path?: string; current?: Selection; message?: string; pending: boolean }>({ path, pending: false });
  // Reset before rendering a different space without remounting the board.
  if (path !== state.path) setState({ path, pending: false });
  const request = useRef<AbortController | null>(null);
  const { current, pending } = state;

  useEffect(() => {
    if (!path) return;
    async function poll() {
      if (!path || document.hidden || request.current) return;
      const controller = request.current = new AbortController();
      try {
        const next = await requestSelection(path, controller);
        if (next && !controller.signal.aborted) setState(old =>
          old.current?.revision === next.revision && old.current.itemId === next.itemId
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
      request.current?.abort();
      request.current = null;
    };
  }, [path]);

  async function select(itemId: string | null) {
    if (!path || !current || pending) return;
    request.current?.abort();
    const controller = request.current = new AbortController();
    setState({ path, current, pending: true });
    try {
      // A stale write must never automatically replace another client's choice.
      const saved = await requestSelection(path, controller, { itemId, revision: current.revision });
      const next = saved ?? await requestSelection(path, controller);
      if (!next) throw new Error();
      if (!controller.signal.aborted) setState({ path, current: next, pending: false,
        message: !saved ? 'Selection changed elsewhere. Check before retrying.' : undefined });
    } catch {
      if (!controller.signal.aborted) setState({ path, current, pending: false, message: 'Could not confirm selection. Try again.' });
    } finally {
      if (request.current === controller) request.current = null;
    }
  }
  return <Context.Provider value={{ ...state, select }}>{children}</Context.Provider>;
}

export function useAgentSelected(id: string) {
  return useContext(Context).current?.itemId === id;
}

export function SelectForAgent({ id }: { id: string }) {
  const { current, pending, message, select } = useContext(Context);
  const selected = current?.itemId === id;
  if (!current) return null;
  return <div className="copy-reference">
    <button type="button" className="secondary" disabled={pending} onClick={() => select(selected ? null : id)}>
      {selected ? 'Clear agent selection' : 'Select for agent'}
    </button>
    <p role="status">{message ?? 'Marks one task in this space. Does not start work or grant edit access.'}</p>
  </div>;
}

export function AgentBadge({ entries }: Pick<SpaceView, 'entries'>) {
  const { current, pending, select, message } = useContext(Context);
  const id = current?.itemId;
  if (!id) return null;
  const title = entries.find(entry => entry.item.id === id)?.item.title ?? id;
  return <div className="agent-badge">
    <strong>Agent</strong>
    <span role="status" title={title}>{title}</span>
    <button type="button" disabled={pending} aria-label="Clear agent selection" title="Clear agent selection"
      onClick={() => select(null)}><Icon name="close" /></button>
    {message && <small role="status">{message}</small>}
  </div>;
}

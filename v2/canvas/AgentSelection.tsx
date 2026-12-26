import { createContext, useCallback, useContext, useEffect, useImperativeHandle, useMemo, useRef, type Ref, useState, type ReactNode } from 'react';
import type { SpaceView } from '../core/planning.js';
import type { CanvasSnapshot } from '../core/canvas-registry.js';
import { canvasSession } from './navigation';
import { Icon } from './icons';

const limit = 50;
type Selection = { revision: number; itemIds: string[] };
type Controls = {
  current?: CanvasSnapshot;
  multiple: boolean;
  setMultiple: (value: boolean) => void;
  pending: boolean;
  message?: string;
  toggle: (id: string) => void;
  select: (itemIds: string[]) => void;
};
// Never changes, so a card that only needs this is not drawn again with the selection.
const Toggle = createContext<(id: string) => void>(() => {});
export const useToggle = () => useContext(Toggle);
const Context = createContext<Controls>({ multiple: false, setMultiple: () => {}, pending: false, toggle: () => {}, select: () => {} });

async function requestSelection(spaceId: string, controller: AbortController, write?: Selection): Promise<CanvasSnapshot | null> {
  const session = await canvasSession;
  const response = await fetch('/api/canvases', {
    cache: 'no-store',
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
    body: JSON.stringify({ session, spaceId, ...write }),
  });
  if (write && response.status === 409) return null;
  if (!response.ok) throw new Error();
  const data = await response.json();
  if (!Number.isSafeInteger(data?.revision) || data.revision < 0 || data.spaceId !== spaceId ||
      !Number.isInteger(data.number) || data.number < 1 || data.number > 999 ||
      typeof data.identity !== 'string' || !data.identity || (data.cue !== null && typeof data.cue !== 'string')) throw new Error();
  const ids = data.itemIds;
  if (!Array.isArray(ids) || ids.length > limit || new Set(ids).size !== ids.length ||
      !ids.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))) throw new Error();
  return data;
}

export function CanvasNumber() {
  const { current } = useContext(Context);
  const number = current?.number.toString().padStart(3, '0');
  const label = number ? 'Canvas ' + number : 'Canvas address unavailable';
  return <span className="canvas-number" data-number={number} aria-label={label}
    title={number ? label + ' · Give this number to your agent to target this tab.' : label}>{number ?? '—'}</span>;
}

export function AgentSelection({ spaceId, children, primary, onCue }: {
  onCue: (cue: string) => void;
  spaceId?: string; children: ReactNode; primary: Ref<(id: string) => void>;
}) {
  const [multiple, setMultiple] = useState(false);
  const path = spaceId;
  const receive = useRef(onCue);
  receive.current = onCue;
  const [state, setState] = useState<{ path?: string; current?: CanvasSnapshot; message?: string; pending: boolean }>({ path, pending: false });
  // Reset before rendering a different space without remounting the board.
  if (path !== state.path) setState({ path, pending: false });
  const request = useRef<AbortController | null>(null);
  const { current, pending } = state;
  const queued = useRef<(string | string[])[]>([]);
  useImperativeHandle(primary, () => id => {
    setMultiple(false);
    void enqueue([id]);
  });

  useEffect(() => {
    setMultiple(false);
    if (!path) return;
    async function poll() {
      if (!path || document.hidden || request.current) return;
      const controller = request.current = new AbortController();
      try {
        const next = await requestSelection(path, controller);
        if (!next || controller.signal.aborted) return;
        setState(old => old.path === path && old.current?.identity === next.identity && old.current.revision === next.revision
          ? old : { path, current: next, pending: false });
        if (next.cue && !document.hidden) receive.current(next.cue);
      } catch {
        if (!controller.signal.aborted) setState({ path, pending: false });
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

  useEffect(() => {
    if (!current?.itemIds.length) setMultiple(false);
  }, [current]);


  // Queue user gestures, never route restoration or polling. A replacement
  // supersedes earlier toggles, including while the initial read is in flight.
  async function enqueue(change: string | string[]) {
    if (!path) return;
    queued.current.push(change);
    if (pending) return;
    request.current?.abort();
    const controller = request.current = new AbortController();
    setState({ path, current, pending: true });
    let next = current;
    try {
      next ??= await requestSelection(path, controller) ?? undefined;
      if (controller.signal.aborted || !next) return;
      do {
        let itemIds = next.itemIds;
        for (const gesture of queued.current.splice(0)) {
          if (Array.isArray(gesture)) itemIds = gesture;
          else if (itemIds.includes(gesture)) itemIds = itemIds.filter(task => task !== gesture);
          else if (itemIds.length < limit) itemIds = [...itemIds, gesture];
          else {
            setState({ path, current: next, pending: false, message: 'Selection full. Remove a task first.' });
            return;
          }
        }
        if (itemIds.length === next.itemIds.length && itemIds.every((id, i) => id === next!.itemIds[i])) {
          setState({ path, current: next, pending: false });
          return;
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
      if (!controller.signal.aborted) setState({ path, pending: false, message: 'Could not confirm selection. Try again.' });
    } finally {
      if (request.current === controller) request.current = null;
    }
  }
  const change = useRef(enqueue);
  change.current = enqueue;
  const toggle = useCallback((id: string) => void change.current(id), []);
  const several = multiple && !!current?.itemIds.length;
  // Every card reads this. Keep it while nothing in it changed.
  const value = useMemo(() => ({ ...state, multiple: several, setMultiple,
    select: (ids: string[]) => void change.current(ids), toggle }), [state, several, toggle]);
  return <Toggle.Provider value={toggle}><Context.Provider value={value}>{children}</Context.Provider></Toggle.Provider>;
}

export function useAgentSelection(id: string) {
  const { current, toggle, multiple } = useContext(Context);
  return { multiple, canvasNumber: current?.number, canvasIdentity: current?.identity, selectionRevision: current?.revision, agentSelected: current?.itemIds.includes(id) ?? false, toggle: () => toggle(id) };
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
  const { current, pending, select, message, multiple, setMultiple } = useContext(Context);
  const ids = current?.itemIds;
  if (!ids?.length) return message ? <div className="agent-badge" role="status">{message}</div> : null;
  const titles = new Map(entries.map(({ item }) => [item.id, item.title]));
  const title = ids.map(id => titles.get(id) ?? id).join('\n');
  const clearLabel = ids.length === 1 ? 'Clear agent selection' : 'Clear all selected tasks';
  return <div className="agent-badge">
    <strong>Agent</strong>
    <span role="status" title={title}>{ids.length === 1 ? title : ids.length + ' tasks selected'}</span>
    <button type="button" aria-pressed={multiple} onClick={() => setMultiple(!multiple)}
      title="Tap tasks to add or remove them without opening details">{multiple ? 'Done' : 'Select more'}</button>
    <button type="button" disabled={pending} aria-label={clearLabel} title={clearLabel}
      onClick={() => { setMultiple(false); select([]); }}><Icon name="close" /></button>
    {message && <small role="status">{message}</small>}
  </div>;
}

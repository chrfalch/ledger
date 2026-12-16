import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { FixtureCommand } from '../server/commands.js';
import { load, Rejected, send } from './api';
import { ThemeSwitch } from '../../web/src/theme.tsx';
import { Activity } from './Activity';
import { Canvas, cardStates, type StateFilter } from './Canvas';
import { Icon } from './icons';
import { Machines } from './Machines';
import { Sheet, type Panel } from './Sheet';
import '@xyflow/react/dist/style.css';
import './styles.css';

type Problem = { message: string; retry?: () => void };
const describe = (error: unknown) => error instanceof Error ? error.message : 'Request failed';

function App() {
  const [{ spaces, view, viewTag }, setData] = useState<Awaited<ReturnType<typeof load>>>({
    spaces: [], view: undefined, viewTag: undefined,
  });
  const [panel, setPanel] = useState<Panel | { type: 'activity' } | { type: 'machines' }>();
  const activityButton = useRef<HTMLButtonElement>(null);
  const machinesButton = useRef<HTMLButtonElement>(null);
  const machinesOpen = panel?.type === 'machines';
  const activityOpen = panel?.type === 'activity';
  const drawerOpen = activityOpen || machinesOpen;
  const board = useRef<HTMLDivElement>(null);
  const jump = useRef<(id: string) => void>(null);
  const [filter, setFilter] = useState<StateFilter>('all');
  const filterSelect = useRef<HTMLSelectElement>(null);
  const [focusId, setFocusId] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [gesturing, setGesturing] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const space = view?.space;
  const entries = view?.entries ?? [];
  const bookmarks = entries.filter(entry => entry.placement.bookmarked);
  const ideas = entries.filter(entry => entry.item.kind === 'idea').length;
  const selected = panel && 'id' in panel ? entries.find(entry => entry.item.id === panel.id) : undefined;
  const disabled = busy || !!problem?.retry;
  const open = (id: string) => setPanel({ type: 'details', id });

  function visit(id: string) {
    jump.current?.(id);
    open(id);
  }

  async function refresh(id?: string, focus?: string, keepDetails?: string) {
    if (drawerOpen) setPanel(undefined);
    setBusy(true);
    setProblem(undefined);
    try {
      const snapshot = await load(id);
      if (snapshot.view) history.replaceState(null, '', '#' + snapshot.view.space.id);
      setData(snapshot);
      // Only switch spaces or focus a local creation by remounting React Flow.
      if (focus || snapshot.view?.space.id !== space?.id) {
        setFilter('all');
        setFocusId(focus);
      }
      if (!keepDetails || !snapshot.view?.entries.some(e => e.item.id === keepDetails)) setPanel(undefined);
    } catch (error) {
      setProblem({ message: `Could not load the canvas. ${describe(error)}`, retry: () => refresh(id, focus, keepDetails) });
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void refresh(); }, []);

  useEffect(() => {
    if (disabled || (panel && panel.type !== 'details') || gesturing) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function poll() {
      try {
        if (document.hidden) return;
        const next = await load(space?.id, signal);
        if (signal.aborted || document.hidden) return;
        if (panel?.type === 'details') {
          // Refresh only coordinator notes. Drafts and their revision guards
          // must stay attached to the version that the operator opened.
          const updates = next.view?.entries.find(e => e.item.id === panel.id)?.updates;
          setData(current => {
            if (!current.view || current.view.space.id !== space?.id) return current;
            const entries = current.view.entries.map(e => e.item.id === panel.id ? { ...e, updates } : e);
            return { ...current, view: { ...current.view, entries } };
          });
          return;
        }
        if (next.viewTag !== viewTag || JSON.stringify(next.spaces) !== JSON.stringify(spaces)) {
          setData(next);
        }
      } catch {
        // Keep the last good view and retry quietly on the next tick.
      } finally {
        if (!signal.aborted) timer = window.setTimeout(poll, 2000);
      }
    }
    timer = window.setTimeout(poll, 2000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [disabled, panel, gesturing, space?.id, viewTag, spaces]);

  async function save(commands: FixtureCommand[]) {
    setBusy(true);
    setProblem(undefined);
    const first = commands[0];
    const id = first.action === 'create-space' ? first.spaceId : space?.id;
    let completed = 0;
    try {
      for (const command of commands) {
        await send(command);
        completed++;
      }
      const keepDetails = ('taskId' in first || first.action === 'set-requirements') && panel?.type === 'details' ? panel.id : undefined;
      if (!keepDetails) setPanel(undefined);
      await refresh(id, first.action === 'create-and-place' ? first.id : 'childId' in first ? first.childId : undefined, keepDetails);
      return true;
    } catch (error) {
      if (error instanceof Rejected && !completed) {
        // Refresh on conflict, but keep the draft and require an explicit new submission.
        try {
          const latest = await load(space?.id);
          setData(latest);
          const current = latest.view?.entries.find(e => e.item.id === selected?.item.id);
          if (selected && !current) setPanel(undefined);
          if (panel?.type === 'row' && panel.rowId &&
              current?.rows?.find(row => row.rowId === panel.rowId)?.promoted) setPanel(undefined);
          setProblem({ message: `${error.message}. Review the latest version before trying again.` });
        } catch (readError) {
          setProblem({ message: `${error.message}. Refresh failed. ${describe(readError)}`, retry: () => refresh(space?.id) });
        }
      } else {
        // Replay the original commands, including both operation IDs for paired writes.
        const reason = completed ? 'Some changes saved.' : 'Save unconfirmed.';
        setProblem({ message: `${reason} ${describe(error)}`, retry: () => save(commands) });
      }
      return false;
    } finally {
      setBusy(false);
    }
  }

  const notice = problem && <div role="alert">
    <span>{problem.message}</span>
    {problem.retry && <button onClick={problem.retry}>Retry</button>}
    <button aria-label="Dismiss" title="Dismiss" onClick={() => setProblem(undefined)}><Icon name="close" /></button>
  </div>;

  return (
    <div className="app" aria-busy={busy}>
      <nav aria-label="Planning">
        <div className="brand">
          <svg width="25" height="25" viewBox="0 0 28 28" aria-hidden="true">
            <rect width="28" height="28" rx="7" fill="#4f46e5" />
            <path d="M8 6v15h13M13 6v10h8" fill="none" stroke="white" strokeWidth="2.5" />
          </svg>
          Ledger
          <ThemeSwitch />
        </div>
        <section>
          <div className="section-title">
            <h2>Spaces</h2>
            <select aria-label="Space" disabled={disabled || !space} value={space?.id ?? ''}
              onChange={event => refresh(event.target.value)}>
              {spaces.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
            </select>
            <button aria-label="New space" title="New space" disabled={disabled} onClick={() => setPanel({ type: 'create-space' })}><Icon name="add" /></button>
          </div>
          {spaces.map(s => <button className="nav-row" key={s.id} disabled={disabled}
            aria-current={space?.id === s.id} onClick={() => refresh(s.id)}>
            <Icon name="space" /><span>{s.title}</span>
          </button>)}
        </section>
        <section className="bookmarks">
          <h2>Bookmarks</h2>
          {bookmarks.map(({ item }) => <button key={item.id} className={`nav-row ${item.kind}`} disabled={disabled}
            onClick={() => visit(item.id)}><Icon name={item.kind} /><span>{item.title}</span></button>)}
          {!bookmarks.length && <p>Bookmark a card to find it here.</p>}
          <select aria-label="Bookmarks" value="" disabled={disabled || !bookmarks.length}
            onChange={event => visit(event.target.value)}>
            <option value="" disabled>Bookmarks ({bookmarks.length})</option>
            {bookmarks.map(({ item }) => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </section>
        <small>Synthetic fixture</small>
      </nav>
      <main>
        <header>
          <h1>{space?.title ?? 'Planning canvas'}</h1>
          {space && <>
            <button aria-label="Rename space" title="Rename space" disabled={disabled} onClick={() => setPanel({ type: 'rename-space' })}><Icon name="edit" /></button>
            <div className="counts">
              <span className="idea"><Icon name="idea" />{ideas} {ideas === 1 ? 'idea' : 'ideas'}</span>
              <span className="task"><Icon name="task" />{entries.length - ideas} {entries.length - ideas === 1 ? 'task' : 'tasks'}</span>
            </div>
          </>}
          <button className="refresh" aria-label="Refresh" title="Refresh" disabled={busy} onClick={() => refresh(space?.id)}><Icon name="refresh" /></button>
          <button ref={machinesButton} className="drawer-toggle" title="Machines" aria-label="Machines"
            aria-expanded={machinesOpen} disabled={disabled}
            onClick={() => setPanel(machinesOpen ? undefined : { type: 'machines' })}>
            <Icon name="machines" /><span>Machines</span>
          </button>
          {space && <button ref={activityButton} className="drawer-toggle" title="Activity" aria-label="Activity"
            aria-expanded={activityOpen} disabled={disabled || !viewTag}
            onClick={() => setPanel(activityOpen ? undefined : { type: 'activity' })}>
            <Icon name="activity" /><span>Activity</span>
          </button>}
          {space && <button className="primary" disabled={disabled} onClick={() => setPanel({ type: 'add' })}><Icon name="add" />Add item</button>}
        </header>
        {entries.length > 0 && <div className="legend">
          <div className="state-filter">
            <label htmlFor="task-state">Task state</label>
            <select id="task-state" ref={filterSelect} value={filter} disabled={disabled || gesturing || drawerOpen}
              onChange={event => setFilter(event.target.value as StateFilter)}>
              <option value="all">All states</option>
              {cardStates.map(state => <option key={state} value={state}>{state[0].toUpperCase() + state.slice(1)}</option>)}
            </select>
            <button disabled={filter === 'all' || disabled || gesturing || drawerOpen}
              aria-label="Clear task state filter" onClick={() => {
                setFilter('all');
                filterSelect.current?.focus();
              }}>Clear</button>
          </div>
          {entries.length - ideas >= 2 && <>
            <span>Parent to child</span>
            <span>Drag prerequisite → waiting task</span>
          </>}
        </div>}
        {(!panel || drawerOpen) && notice}
        <div className="surface" onClick={event => {
          if (drawerOpen && event.target === event.currentTarget) setPanel(undefined);
        }}>
          {machinesOpen && <Machines close={() => { setPanel(undefined); machinesButton.current?.focus(); }} />}
          {activityOpen && view && viewTag && <Activity key={viewTag} view={view} viewTag={viewTag}
            close={() => { setPanel(undefined); activityButton.current?.focus(); }}
            refresh={() => refresh(view.space.id)}
            jump={id => {
              setPanel(undefined);
              jump.current?.(id);
              requestAnimationFrame(() => document.getElementById('card-' + id)?.focus({ preventScroll: true }));
            }} />}
          <div className="board" ref={board} inert={drawerOpen}>
            {entries.length ? <Canvas filter={filter} board={board} key={space!.id + ':' + focusId} entries={entries} focusId={focusId} jump={jump}
              setGesturing={setGesturing}
              busy={disabled} open={open} save={save} visit={visit}
              editRow={(id, rowId) => setPanel({ type: 'row', id, rowId })} /> :
              <div className="empty">
                <Icon name="space" />
                <h2>{busy ? 'Loading canvas…' : space ? 'This space is empty' : 'No space open'}</h2>
                {!disabled && <button className="secondary" onClick={() => setPanel({ type: space ? 'add' : 'create-space' })}>
                  {space ? 'Add an idea or task' : 'Create a space'}
                </button>}
              </div>}
          </div>
        </div>
      </main>
      {panel && !drawerOpen && <Sheet key={selected?.item.id} panel={panel} view={view} entry={selected} disabled={disabled}
        notice={notice} visit={visit} close={() => { if (!busy) setPanel(undefined); }} save={save} />}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);

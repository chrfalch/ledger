import { cameraValue, readRoute } from './navigation';
import type { Viewport } from '@xyflow/react';
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { FixtureCommand } from '../server/commands.js';
import { load, Rejected, send } from './api';
import { ThemeSwitch } from '../../web/src/theme.tsx';
import { RemovalFade } from './RemovalFade';
import { Activity } from './Activity';
import { Search } from './Search';
import { visibleTaskIds } from '../core/visibility.js';
import { Canvas, cardState, cardStates, type StateFilter } from './Canvas';
import { Icon } from './icons';
import { Machines } from './Machines';
import { ShareItem } from './ShareItem';
import { Sheet, type Panel } from './Sheet';
import '@xyflow/react/dist/style.css';
import './styles.css';

type Problem = { message: string; retry?: () => void };
const describe = (error: unknown) => error instanceof Error ? error.message : 'Request failed';

const stateTitle = (state: string) => state[0].toUpperCase() + state.slice(1);

function StatePicker({ value, change, disabled }: {
  value: StateFilter; change: (next: StateFilter) => void; disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const hidden = cardStates.filter(state => !value.includes(state));
  const summary = !hidden.length ? 'All states' : hidden.length === 1 ? 'Except ' + stateTitle(hidden[0])
    : value.length === 1 ? stateTitle(value[0]) : value.length + ' of ' + cardStates.length;

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (!picker.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return <div className="state-filter" ref={picker} onKeyDown={e => {
    if (e.key === 'Escape' && open) { e.preventDefault(); close(); }
  }}>
    Task state
    <button className="state-trigger" ref={trigger} disabled={disabled} aria-expanded={open}
      aria-label={'Task state: ' + summary} onClick={() => setOpen(!open)}>{summary} ▾</button>
    {open && <fieldset disabled={disabled}>
      <legend className="sr-only">Visible states</legend>
      <div>
        <button onClick={() => change(cardStates)}>Select all</button>
        <button onClick={() => change([])}>Select none</button>
      </div>
      {cardStates.map(state => <label key={state}>
        <input type="checkbox" checked={value.includes(state)} onChange={e =>
          change(cardStates.filter(s => s === state ? e.target.checked : value.includes(s)))} />
        {stateTitle(state)}
      </label>)}
    </fieldset>}
    <button disabled={!hidden.length || disabled} aria-label="Clear task state filter"
      onClick={() => { change(cardStates); close(); }}>Clear</button>
  </div>;
}

function App() {
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('ledger.v2.sidebar') === 'closed'; }
    catch { return false; }
  });
  const sidebarButton = useRef<HTMLButtonElement>(null);
  const sidebarLabel = collapsed ? 'Open sidebar' : 'Close sidebar';
  const sidebarToggle = (
    <button ref={sidebarButton} aria-label={sidebarLabel} title={sidebarLabel} aria-controls="planning-sidebar"
      aria-expanded={!collapsed} onClick={() => {
        setCollapsed(value => !value);
        requestAnimationFrame(() => sidebarButton.current?.focus({ preventScroll: true }));
      }}>
      <Icon name="sidebar" />
    </button>
  );
  useEffect(() => {
    try { localStorage.setItem('ledger.v2.sidebar', collapsed ? 'closed' : 'open'); }
    catch { /* The toggle still works when device storage is unavailable. */ }
  }, [collapsed]);
  const [{ spaces, view, viewTag, cue }, setData] = useState<Awaited<ReturnType<typeof load>>>({
    spaces: [], view: undefined, viewTag: undefined, cue: undefined,
  });
  const [panel, setPanel] = useState<Panel | { type: 'activity' } | { type: 'machines' }>();
  const activityButton = useRef<HTMLButtonElement>(null);
  const machinesButton = useRef<HTMLButtonElement>(null);
  const machinesOpen = panel?.type === 'machines';
  const activityOpen = panel?.type === 'activity';
  const drawerOpen = activityOpen || machinesOpen;
  const board = useRef<HTMLDivElement>(null);
  const jump = useRef<(id: string) => void>(null);
  const [filter, setFilter] = useState<StateFilter>(cardStates);
  const [related, setRelated] = useState<string>();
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

  const [restored, setRestored] = useState<{ epoch: number; camera?: Viewport }>({ epoch: 0 });
  const navigating = useRef(false);
  const currentHash = useRef('');
  const dirty = useRef(false);
  const seenCue = useRef<string | null | undefined>(undefined);
  useEffect(() => { dirty.current = false; }, [panel]);
  function recordCamera(camera: Viewport) {
    if (navigating.current || location.hash !== currentHash.current || !space) return;
    const { params } = readRoute();
    params.set('view', cameraValue(camera));
    const hash = '#' + space.id + '?' + params;
    if (hash !== currentHash.current) {
      history.replaceState(null, '', hash);
      currentHash.current = hash;
    }
  }

  async function refresh(id?: string, focus?: string, keepDetails?: string, linked?: string, route?: ReturnType<typeof readRoute>) {
    if (drawerOpen) setPanel(undefined);
    setBusy(true);
    setProblem(undefined);
    try {
      const snapshot = await load(linked === undefined ? id : undefined);
      if (route && route.space !== readRoute().space) return;
      if (linked !== undefined) {
        if (snapshot.view && snapshot.view.space.id === id && snapshot.view.entries.some(e => e.item.id === linked)) {
          open(linked);
          keepDetails = linked;
          focus = linked;
        } else {
          setProblem({ message: 'This task is unavailable in the linked space.' });
        }
      }
      setData(snapshot);
      seenCue.current = snapshot.cue;
      // Only switch spaces or focus a local creation by remounting React Flow.
      if (focus || snapshot.view?.space.id !== space?.id) {
        setRelated(undefined);
        setFilter(cardStates);
        setFocusId(focus);
      }
      if (!keepDetails || !snapshot.view?.entries.some(e => e.item.id === keepDetails)) setPanel(undefined);
      if (route) {
        const params = route.params;
        const states = params.get('states')?.split(',');
        setFilter(states && (states[0] === '' || states.some(v => cardStates.some(s => s === v)))
          ? cardStates.filter(s => states.includes(s)) : cardStates);
        const target = params.get('related');
        setRelated(snapshot.view?.entries.find(e => e.item.id === target)?.item.id);
        if (params.has('sidebar')) setCollapsed(params.get('sidebar') === 'closed');
        const drawer = params.get('panel');
        if (!linked && (drawer === 'machines' || drawer === 'activity')) setPanel({ type: drawer });
        setFocusId(keepDetails);
        setRestored(prev => ({ epoch: prev.epoch + 1, camera: route.camera }));
      } else if (focus || snapshot.view?.space.id !== space?.id) {
        setRestored(prev => ({ epoch: prev.epoch }));
      }
    } catch (error) {
      setProblem({ message: `Could not load the canvas. ${describe(error)}`, retry: () => refresh(id, focus, keepDetails, linked, route) });
    } finally {
      setBusy(false);
    }
  }

  function followLink() {
    const route = readRoute();
    navigating.current = true;
    const linked = route.params.get('task') ?? undefined;
    void refresh(linked === undefined ? undefined : route.space, undefined, undefined, linked, route);
  }

  useEffect(() => { followLink(); }, []);
  const detailId = panel?.type === 'details' ? selected?.item.id : undefined;
  const drawer = drawerOpen ? panel.type : undefined;
  useEffect(() => {
    if (!space) return;
    const restoring = navigating.current;
    navigating.current = false;
    const old = readRoute();
    const params = new URLSearchParams();
    if (detailId) params.set('task', detailId);
    if (filter.length !== cardStates.length) params.set('states', filter.join(','));
    if (related) params.set('related', related);
    if (drawer) params.set('panel', drawer);
    params.set('sidebar', collapsed ? 'closed' : 'open');
    const sameGraph = old.space === space.id && old.params.get('related') === params.get('related');
    if (sameGraph && old.camera) params.set('view', cameraValue(old.camera));
    const hash = '#' + space.id + '?' + params;
    if (location.hash !== hash) {
      if (restoring || !currentHash.current) history.replaceState(null, '', hash);
      else history.pushState(null, '', hash);
    }
    currentHash.current = hash;
  }, [space?.id, detailId, filter, collapsed, related, drawer, restored.epoch]);

  useEffect(() => {
    function navigate() {
      if (location.hash === currentHash.current) return;
      if (busy || gesturing || dirty.current || (panel && !drawerOpen && panel.type !== 'details')) {
        history.replaceState(null, '', currentHash.current);
        setProblem({ message: 'Finish the current action or close the panel before following a task link.' });
      } else followLink();
    }
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, [panel, busy, gesturing, drawerOpen, space?.id]);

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
          seenCue.current = next.cue;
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
        if (next.cue && next.cue !== seenCue.current) {
          seenCue.current = next.cue;
          if (!dirty.current) {
            try {
              const parsed = JSON.parse(next.cue) as { action?: unknown; space?: unknown };
              if (parsed.action === 'open' && typeof parsed.space === 'string' &&
                  parsed.space !== space?.id && next.spaces.some(s => s.id === parsed.space)) {
                void refresh(parsed.space);
                return;
              }
            } catch { /* Ignore malformed hints. */ }
          }
        }
        if (next.cue !== cue || next.viewTag !== viewTag || JSON.stringify(next.spaces) !== JSON.stringify(spaces)) {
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
  }, [disabled, panel, gesturing, space?.id, viewTag, spaces, cue]);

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
      const keepDetails = panel?.type === 'details' && ('taskId' in first ||
        first.action === 'set-requirements' || first.action === 'set-description' ||
        first.action === 'add-placement') ? panel.id : undefined;
      if (!keepDetails) setPanel(undefined);
      await refresh(id, first.action === 'create-and-place' ? first.id : 'childId' in first ? first.childId : undefined, keepDetails);
      return true;
    } catch (error) {
      if (error instanceof Rejected && !completed) {
        // Refresh on conflict, but keep the draft and require an explicit new submission.
        try {
          const latest = await load(space?.id);
          setData(latest);
          seenCue.current = latest.cue;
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

  const hidden = panel?.type === 'details' && selected && (
    !filter.includes(cardState(selected)) ? 'Hidden by the current task state filter.' :
    selected.item.kind === 'task' && !visibleTaskIds(entries).has(selected.item.id) ? 'Inside a folded branch.' : undefined);
  const notice = problem ? <div role="alert">
    <span>{problem.message}</span>
    {problem.retry && <button onClick={problem.retry}>Retry</button>}
    <button aria-label="Dismiss" title="Dismiss" onClick={() => setProblem(undefined)}><Icon name="close" /></button>
  </div> : hidden && <p role="status">{hidden}</p>;

  return (
    <div onInputCapture={event => { if ((event.target as Element).closest('dialog')) dirty.current = true; }} className="app" data-collapsed={collapsed} aria-busy={busy}>
      <nav aria-label="Planning" id="planning-sidebar" hidden={collapsed}>
        <div className="brand">
          <svg width="25" height="25" viewBox="0 0 28 28" aria-hidden="true">
            <rect width="28" height="28" rx="7" fill="#4f46e5" />
            <path d="M8 6v15h13M13 6v10h8" fill="none" stroke="white" strokeWidth="2.5" />
          </svg>
          Ledger
          <ThemeSwitch />
          {!collapsed && sidebarToggle}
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
            onClick={() => visit(item.id)}><Icon name="bookmark" /><span>{item.title}</span></button>)}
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
          {collapsed && sidebarToggle}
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
          {space && <Search key={space.id} entries={entries} onPick={visit}
            disabled={disabled || gesturing || !!panel} />}
          {space && <button ref={activityButton} className="drawer-toggle" title="Activity" aria-label="Activity"
            aria-expanded={activityOpen} disabled={disabled || !viewTag}
            onClick={() => setPanel(activityOpen ? undefined : { type: 'activity' })}>
            <Icon name="activity" /><span>Activity</span>
          </button>}
          {space && <button className="primary" disabled={disabled} onClick={() => setPanel({ type: 'add' })}><Icon name="add" />Add item</button>}
        </header>
        {entries.length > 0 && <div className="legend">
          <StatePicker key={space?.id} value={filter} change={next => { setRestored({ epoch: restored.epoch }); setRelated(undefined); setFilter(next); }} disabled={disabled || gesturing || drawerOpen} />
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
            {space && <RemovalFade key={space.id} entries={entries} />}
            {entries.length ? <Canvas camera={restored.camera} recordCamera={recordCamera} cue={cue} related={related} clearRelated={() => setRelated(undefined)} filter={filter} board={board} key={space!.id + ':' + focusId + ':' + restored.epoch} entries={entries} focusId={focusId} jump={jump}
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
        notice={<>{notice}
          {panel.type === 'details' && space && <ShareItem spaces={spaces} source={space.id}
            itemId={panel.id} disabled={disabled} save={save} />}
        </>} visit={visit} showRelated={id => {
          setPanel(undefined);
          setRelated(id);
        }} close={() => { if (!busy) setPanel(undefined); }} save={save} />}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);

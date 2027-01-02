import { SpaceRemoval } from './SpaceRemoval';
import { ChangeProvider } from './Changes';
import { AgentSelection, AgentBadge } from './AgentSelection';
import { rememberSpace, rememberTask } from './recent';
import { loadPreferences, readRoute, savePreferences } from './navigation';

import type { Viewport } from '@xyflow/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Item, SpaceView } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import { load, Rejected, send } from './api';
import { NewTask, type Created } from './NewTask';
import { onAdded } from './addQueue';
import { onTextSaved, textEdits } from './textEdits';
import { UnsavedNotice } from './Unsaved';
import { RemovalFade } from './RemovalFade';
import { Activity } from './Activity';
import { PlanHistory } from './PlanHistory';
import { runPlace, runRows } from './runRows';
import { defaultStates } from '../core/preferences.js';
import { Canvas, cardState, cardStates } from './Canvas';
import { carriers, neededIn, readNeedsMe, saveNeedsMe, standsFor, type StateFilter } from './filters';
import { Icon } from './icons';
import { showAttempt } from './Attempts';
import { Inbox, UndoNotice, useInbox, type InboxTarget, type Undo } from './Inbox';
import { Machines } from './Machines';
import { Sheet, type Panel } from './Sheet';
import { NewSpace, SpaceSettings } from './SpaceSettings';
import { TopBar, useMediaQuery } from './TopBar';
import '@xyflow/react/dist/style.css';
import './styles.css';

type Problem = { message: string; retry?: () => void };
// Forms for rows, steps and links stay on the version they opened with.
// A change of only the text is safe to show under them.
function textOnly(shown: Item, recent?: Item) {
  if (!recent || recent.revision <= shown.revision) return false;
  const rest = ({ title: _, description: __, revision: ___, ...item }: Item) => JSON.stringify(item);
  return rest(shown) === rest(recent);
}
// Text in a field that saves itself must not hold back a link, but another
// agent must not take the page away from under the caret. The same goes for search.
const typing = () => !!document.activeElement?.closest('[data-in-place], .task-search');
const describe = (error: unknown) => error instanceof Error ? error.message : 'Request failed';

const differs = (a: unknown, b: unknown) => a !== b && JSON.stringify(a) !== JSON.stringify(b);

function App() {
  const preferences = useRef<{ space: string; value: import('../core/preferences').Preferences } | null>(null);
  const [{ spaces, trial, view, viewTag }, setData] = useState<Awaited<ReturnType<typeof load>>>({
    spaces: [], trial: false, view: undefined, viewTag: undefined,
  });
  const [workflow, setWorkflow] = useState<{ space: string; id: string }>();
  const [panel, setPanel] = useState<Panel | { type: 'create-space'; parentSpaceId?: string } | { type: 'space-settings' } | { type: 'add'; kind: Item['kind']; from?: string; start?: string } | { type: 'activity' } | { type: 'plan-history' } | { type: 'machines' } | { type: 'inbox' }>();
  const activityButton = useRef<HTMLButtonElement>(null);
  const machinesButton = useRef<HTMLButtonElement>(null);
  const overflowButton = useRef<HTMLButtonElement>(null);
  const machinesOpen = panel?.type === 'machines';
  const inboxOpen = panel?.type === 'inbox';
  const inboxButton = useRef<HTMLButtonElement>(null);
  const [epoch, setEpoch] = useState(0);
  const inbox = useInbox(epoch, inboxOpen);
  const [undo, setUndo] = useState<Undo>();
  // The task that was opened from the inbox or from Activity. Closing it returns
  // there, until the operator goes somewhere else.
  const origin = useRef<{ panel: 'inbox' | 'activity'; task: string }>(undefined);
  const cameBack = useRef<string>(undefined);
  const activityOpen = panel?.type === 'activity' || panel?.type === 'plan-history';
  const drawerOpen = activityOpen || machinesOpen || inboxOpen;
  const phone = useMediaQuery('(max-width: 680px)');
  const desktop = useMediaQuery('(min-width: 1100px)');
  const docked = desktop && panel?.type === 'details';
  const modalOpen = !!panel && !drawerOpen && !docked;
  const leaveGuard = useRef<(() => boolean) | null>(null);
  const canSwitch = () => !docked || (leaveGuard.current?.() ?? true);
  const board = useRef<HTMLDivElement>(null);
  const jump = useRef<(id: string) => void>(null);
  const [filter, setFilter] = useState<StateFilter>(defaultStates);
  const [needsMe, setNeedsMe] = useState(false);
  // The rows of the inbox decide, so that both always agree. Other news must not lay out the graph again.
  const neededTasks = inbox.feed && view && neededIn(inbox.feed.needs, view.space.id);
  const needed = useMemo(() => neededTasks, [neededTasks?.join()]);
  const [related, setRelated] = useState<string>();
  const [focusId, setFocusId] = useState<string>();
  const [removal, setRemoval] = useState<'remove' | 'restore'>();
  const [busy, setBusy] = useState(true);
  const [gesturing, setGesturing] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const space = view?.space;
  const currentSpace = useRef<string>(undefined);
  currentSpace.current = space?.id;
  const entries = view?.entries ?? [];
  const bookmarks = entries.filter(entry => entry.placement.bookmarked);
  const ideas = entries.filter(entry => entry.item.kind === 'idea').length;
  const selected = panel && 'id' in panel ? entries.find(entry => entry.item.id === panel.id) : undefined;
  const disabled = busy || !!removal || !!problem?.retry;
  const tasks = useMemo(() => new Map(entries.map(e => [e.item.id, e])), [entries]);
  const [explicit, setExplicit] = useState(false);
  const open = (id: string, user = true, trail: string[] = [], approval?: string) => {
    setExplicit(user);
    setPanel({ type: 'details', id, trail, approval });
  };

  const primary = useRef<(id: string) => void>(null);
  function openTask(id: string, trail: string[] = []) {
    if (entries.some(e => e.item.id === id && e.item.kind === 'task')) primary.current?.(id);
    open(id, true, trail);
  }

  function selectCard(id: string) {
    if (panel?.type === 'details' && panel.id === id) return;
    if (!canSwitch()) return;
    origin.current = undefined;
    openTask(id);
  }

  function visit(id: string, trail: string[] = []) {
    // A run and its owner share one card. Moving between them keeps the board still.
    const card = (task?: string) => task && (runPlace(task, tasks)?.owner ?? task);
    if (panel?.type !== 'details' || card(id) !== card(panel.id)) jump.current?.(id);
    openTask(id, trail);
  }

  function visitFromBoard(id: string) {
    if (!canSwitch()) return;
    origin.current = undefined;
    visit(id);
  }

  // Search can find a task in any space. The guard above has asked already, so
  // this follows the link itself.
  function visitAnywhere(target: string, id: string) {
    if (target === space?.id && tasks.has(id)) return visitFromBoard(id);
    if (!leave()) return;
    history.pushState(null, '', '#' + target + '?task=' + encodeURIComponent(id));
    followLink();
  }

  function showOrigin() {
    const { panel: type, task } = origin.current!;
    cameBack.current = task;
    origin.current = undefined;
    setPanel({ type });
  }

  // A link, so that Back returns here as well.
  const openFrom = (type: 'inbox' | 'activity') => ({ space: target, task, attempt }: InboxTarget) => {
    origin.current = { panel: type, task };
    attemptFor.current = attempt;
    location.hash = '#' + target + '?task=' + encodeURIComponent(task);
  };

  // An inbox row's Start… opens the task with the Start sheet over it.
  const startFor = useRef<string>(undefined);
  const startFrom = (target: InboxTarget) => { startFor.current = target.task; openFrom('inbox')(target); };
  // An inbox row about an attempt opens it in Run & details.
  const attemptFor = useRef<{ action: string; number: number }>(undefined);
  useEffect(() => {
    if (panel?.type !== 'details' || !selected) return;
    startFor.current = undefined;
    const attempt = attemptFor.current;
    attemptFor.current = undefined;
    if (attempt) requestAnimationFrame(() => showAttempt(attempt));
  }, [panel, selected]);

  function closePanel() {
    if (origin.current && panel?.type === 'details') showOrigin();
    else setPanel(undefined);
  }

  // Any other choice in the top bar leaves that task.
  function leave() {
    if (!canSwitch()) return false;
    origin.current = undefined;
    return true;
  }

  const [restored, setRestored] = useState<{ epoch: number; camera?: Viewport }>({ epoch: 0 });
  const navigating = useRef(false);
  const currentHash = useRef('');
  const dirty = useRef(false);
  const [cue, setCue] = useState<string>();
  const seenCue = useRef<string>(undefined);
  function receiveCue(value: string) {
    if (disabled || gesturing || dirty.current || typing() || (modalOpen && panel.type !== 'details')) return;
    try {
      const { nonce, action, space: target, id } = JSON.parse(value);
      if (typeof nonce !== 'string' || !nonce || nonce === seenCue.current) return;
      const key = 'ledger.v2.lastCue';
      try { if (sessionStorage.getItem(key) === nonce) return; } catch { /* Memory only. */ }
      seenCue.current = nonce;
      try { sessionStorage.setItem(key, nonce); } catch { /* Memory only. */ }
      if (action === 'open' && typeof target === 'string' && target !== space?.id && spaces.some(s => s.id === target)) {
        void refresh(target, undefined, undefined, undefined, 'agent');
      } else if ((action === 'highlight' || action === 'focus') && target === space?.id && typeof id === 'string') {
        setCue(value);
      }
    } catch { /* Ignore malformed hints. */ }
  }
  useEffect(() => { dirty.current = false; }, [panel]);
  function recordCamera(camera: Viewport) {
    if (navigating.current || location.hash !== currentHash.current || !space) return;
    const active = preferences.current;
    if (!active || active.space !== space.id) return;
    const old = active.value.flowCamera;
    if (old && old.x === camera.x && old.y === camera.y && old.zoom === camera.zoom) return;
    active.value = { ...active.value, flowCamera: camera };
    savePreferences(space.id, active.value);
  }

  async function refresh(id?: string, focus?: string, keepDetails?: string, linked?: string, route?: ReturnType<typeof readRoute> | 'agent') {
    if (drawerOpen && id === space?.id) setPanel(undefined);
    setBusy(true);
    setProblem(undefined);
    try {
      const snapshot = await load(linked === undefined ? id : undefined);
      const nextSpace = snapshot.view?.space.id;
      const switching = nextSpace !== space?.id;
      const saved = switching && nextSpace ? await loadPreferences(nextSpace) : undefined;
      // Input may have arrived while the addressed space was loading.
      if (route === 'agent' ? dirty.current || typing() || document.hidden : route && route.space !== readRoute().space) return;
      const definition = route && route !== 'agent' ? route.workflow : undefined;
      const found = !!definition && definition !== 'invalid' && nextSpace === id;
      if (route || switching) setWorkflow(found ? { space: nextSpace!, id: definition } : undefined);
      if (definition && !found) setProblem({ message: 'This workflow link is invalid or its space is unavailable.' });
      if (linked !== undefined) {
        if (snapshot.view && snapshot.view.space.id === id && snapshot.view.entries.some(e => e.item.id === linked)) {
          const approval = route && route !== 'agent' ? route.approval : undefined;
          open(linked, !approval, [], approval);
          keepDetails = linked;
          focus = linked;
        } else {
          setProblem({ message: 'This task is unavailable in the linked space.' });
        }
      }
      setData(snapshot);
      if (!keepDetails || !snapshot.view?.entries.some(e => e.item.id === keepDetails)) setPanel(undefined);
      // A new item opens while its images upload or its PR is linked.
      else if (panel?.type === 'add') open(keepDetails, false);
      const returning = !!route && route !== 'agent' && linked === undefined && !definition && !!origin.current;
      if (returning) showOrigin();
      if (switching) {
        const value = saved ?? { collapsed: false, states: [...defaultStates] };
        preferences.current = saved === undefined || !nextSpace ? null : { space: nextSpace, value };
        // Extend prior defaults while preserving explicitly narrowed filters.
        const states = new Set(value.states);
        const added: Partial<Record<StateFilter[number], number>> = { waiting: 2, skipped: 3, template: 4 };
        const newer = saved ? defaultStates.filter(s => (added[s] ?? 0) > (saved.stateVersion ?? 1)) : [];
        if (defaultStates.every(s => newer.includes(s) || states.has(s))) newer.forEach(s => states.add(s));
        setFilter(cardStates.filter(s => states.has(s)));
        setNeedsMe(!!nextSpace && readNeedsMe(nextSpace));
        setRelated(snapshot.view?.entries.find(e => e.item.id === value.related)?.item.id);
        // Only resume on entry. Following history back to the bare current
        // space dismisses the sheet. A specific link always wins, even if stale.
        if (linked === undefined && !definition && !returning) {
          if (value.panel === 'machines') setPanel({ type: value.panel });
          else if (value.selected && snapshot.view?.entries.some(e => e.item.id === value.selected)) {
            open(value.selected, false);
          }
        }
        setFocusId(focus);
        setRestored(prev => ({ epoch: prev.epoch + 1, camera: value.flowCamera }));
      } else if (focus && !route) {
        setRelated(undefined);
        setFilter(defaultStates);
        filterNeedsMe(false);
        setFocusId(focus);
        setRestored(prev => ({ epoch: prev.epoch }));
      }
    } catch (error) {
      setProblem({ message: `Could not load the canvas. ${describe(error)}`, retry: () => refresh(id, focus, keepDetails, linked, route) });
    } finally {
      setBusy(false);
    }
  }

  function filterNeedsMe(on: boolean) {
    setNeedsMe(on);
    if (space) saveNeedsMe(space.id, on);
  }

  function afterWorkflow(task?: string) {
    if (task && !canSwitch()) return;
    void refresh(space?.id, task, task ?? detailId, task);
  }

  function followLink() {
    const route = readRoute();
    navigating.current = true;
    const linked = route.task;
    void refresh(linked === undefined && !route.workflow ? undefined : route.space, undefined, undefined, linked, route);
  }

  useEffect(() => { followLink(); }, []);
  const detailId = panel?.type === 'details' ? selected?.item.id : undefined;
  const approval = panel?.type === 'details' ? panel.approval : undefined;
  useEffect(() => {
    if (explicit && space && selected && detailId) rememberTask({ id: detailId, space: space.id, title: selected.item.title });
  }, [space?.id, detailId, explicit]);
  useEffect(() => { if (space) rememberSpace(space.id); }, [space?.id]);
  const drawer = machinesOpen ? panel.type : undefined;
  useEffect(() => {
    if (!space) {
      if (!busy && currentHash.current) {
        history.replaceState(null, '', location.pathname + location.search);
        currentHash.current = '';
        navigating.current = false;
      }
      return;
    }
    const restoring = navigating.current;
    navigating.current = false;
    const hash = '#' + space.id + (detailId ? '?task=' + encodeURIComponent(detailId) + (approval ? '&approval=' + approval : '') :
      workflow?.space === space.id ? '?workflow=' + workflow.id : '');
    if (location.hash !== hash) {
      if (restoring || !currentHash.current) history.replaceState(null, '', hash);
      else history.pushState(null, '', hash);
    }
    currentHash.current = hash;
  }, [space?.id, detailId, approval, workflow, restored.epoch]);

  useEffect(() => {
    const active = preferences.current;
    if (!active || active.space !== space?.id) return;
    const old = active.value;
    const changedGraph = old.related !== related || old.states.join() !== filter.join();
    if (!changedGraph && old.panel === drawer && old.selected === detailId) return;
    active.value = { ...old, stateVersion: 4, collapsed: old.collapsed, states: [...filter], related, selected: detailId, panel: drawer,
      filterLayout: changedGraph ? undefined : old.filterLayout,
      flowCamera: old.related !== related ? undefined : old.flowCamera };
    savePreferences(active.space, active.value);
  }, [space?.id, filter, related, drawer, detailId]);

  useEffect(() => {
    function navigate() {
      if (location.hash === currentHash.current) return;
      if (busy || removal || gesturing || dirty.current || document.querySelector('[data-workflow-dirty=true], [data-unsaved-rules=true]')) {
        history.replaceState(null, '', currentHash.current);
        setProblem({ message: 'Finish the current action or close the panel before following a link.' });
      } else followLink();
    }
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, [panel, busy, removal, gesturing, drawerOpen, space?.id]);

  // The poll that the open sheet took in last, and the view that this gave.
  const taken = useRef<{ from: SpaceView; into: SpaceView; panel: typeof panel }>(undefined);
  const shownView = useRef(view);
  shownView.current = view;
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
        if (next.view?.space.id !== space?.id) {
          if (!dirty.current) void refresh(next.view?.space.id);
          return;
        }
        // The rules are read again before every change, so they can follow along.
        if (panel?.type === 'details' && !panel.rules) {
          // Keep the original item, row and dependency revisions for open editors.
          // Observations can change independently while the sheet is open.
          const observed = next.view;
          if (!observed) return;
          const live = new Map(observed.entries.map(e => [e.item.id, e]));
          textEdits.observe(observed.entries.map(e => e.item));
          // An unchanged poll returns the same object, and then nothing renders.
          const last = taken.current;
          if (observed === shownView.current ||
              (last?.from === observed && last.into === shownView.current && last.panel === panel)) return;
          setData(current => {
            if (signal.aborted || !current.view || current.view.space.id !== observed.space.id) return current;
            const entries = current.view.entries.map(entry => {
              const recent = live.get(entry.item.id);
              // Replace only the addressed approval state. A changed or missing
              // request invalidates even a decision preview already on screen.
              // Other tasks have no open form, so a listed run can follow its steps.
              const linkedApproval = panel.approval || panel.id !== entry.item.id;
              return { ...entry, item: textOnly(entry.item, recent?.item) ? recent!.item : entry.item, ...(linkedApproval && {stepState: recent?.stepState}), images: recent?.images, saved: recent?.saved, npmLinks: recent?.npmLinks, delivery: recent?.delivery, foldedState: recent?.foldedState,
                deliverySteps: recent?.deliverySteps, completion: recent?.completion, childrenProgress: recent?.childrenProgress,
                updates: recent?.updates, reviewSubject: recent?.reviewSubject, template: recent?.template, run: recent?.run,
                unmetPrerequisites: recent?.unmetPrerequisites, ready: recent?.ready, observed: recent?.observed, start: recent?.start };
            });
            const into = { ...current.view, entries, workers: observed.workers, prNodes: observed.prNodes, issueNodes: observed.issueNodes };
            taken.current = { from: observed, into, panel };
            return { ...current, view: into };
          });
          return;
        }
        textEdits.observe(next.view?.entries.map(e => e.item) ?? []);
        if (next.viewTag !== viewTag || differs(next.view?.workers, view?.workers) || differs(next.spaces, spaces)) {
          setData(next);
          closeRemoved(next.view);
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
  }, [disabled, panel, gesturing, space?.id, viewTag, spaces, view?.workers]);

  // Show saved text at once, also behind the open task.
  useEffect(() => onTextSaved(item => setData(current => current.view ? { ...current, view: { ...current.view,
    entries: current.view.entries.map(entry => entry.item.id === item.id && textOnly(entry.item, item) ? { ...entry, item } : entry) } } : current)), []);

  const closeRemoved = (next?: SpaceView) => setPanel(shown => shown?.type === 'details' && !next?.entries.some(entry => entry.item.id === shown.id) ? undefined : shown);

  // Shows what is on the server now without pausing the page or its forms.
  const reads = useRef(0);
  async function reload() {
    const read = ++reads.current;
    const next = await load(space?.id).catch(() => undefined);
    if (read !== reads.current || !next?.view || next.view.space.id !== currentSpace.current) return;
    textEdits.observe(next.view.entries.map(entry => entry.item));
    setData(next);
    closeRemoved(next.view);
    return next.view;
  }
  useEffect(() => onAdded(job => { if (job.space === currentSpace.current) void reload(); }));

  async function created({ id, space: target, another, details }: Created) {
    if (another) {
      // The window stays open. The board fills in behind it.
      await reload();
    } else if (target === space?.id) await refresh(target, id, details ? id : undefined);
    else {
      setPanel(undefined);
      location.hash = '#' + target + '?task=' + encodeURIComponent(id);
    }
  }
  function closeNew() {
    if (panel?.type === 'add' && panel.from) open(panel.from, false);
    else setPanel(undefined);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) document.querySelector<HTMLElement>('.topbar-add')?.focus();
    });
  }

  function closeSpace() {
    setPanel(undefined);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) document.querySelector<HTMLElement>('.space-trigger')?.focus();
    });
  }

  async function save(commands: FixtureCommand[]) {
    setBusy(true);
    setProblem(undefined);
    const first = commands[0];
    const id = space?.id;
    let completed = 0;
    try {
      for (const command of commands) {
        await send(command);
        completed++;
      }
      const keepDetails = panel?.type === 'details' && ('taskId' in first ||
        first.action === 'set-step' || first.action === 'set-requirements' || first.action === 'set-description' ||
        first.action === 'add-placement' || first.action === 'rename' || first.action === 'create-row' ||
        first.action === 'update-placement' || first.action === 'edit-row' || first.action === 'delete-row' || first.action === 'promote-and-place') ? panel.id : undefined;
      if (!keepDetails) setPanel(undefined);
      await refresh(id, !keepDetails && 'childId' in first ? first.childId : undefined, keepDetails);
      return true;
    } catch (error) {
      if (error instanceof Rejected && !completed) {
        // Refresh on conflict, but keep the draft and require an explicit new submission.
        try {
          const latest = await load(space?.id);
          setData(latest);
          const current = latest.view?.entries.find(e => e.item.id === selected?.item.id);
          if (selected && !current) setPanel(undefined);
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

  // The steps of a template or a run come from its workflow.
  // From search a task goes in the space, not under the open task.
  const from = panel?.type === 'add' && panel.kind === 'task' && panel.start === undefined && panel.from ? tasks.get(panel.from) : undefined;
  const newParent = from?.item.kind === 'task' && !from.template && !runPlace(from.item.id, tasks) ? from.item : undefined;

  // A listed run has no card. Its owner decides whether it is on the board.
  const place = panel?.type === 'details' && selected ? runPlace(selected.item.id, tasks) : undefined;
  const shown = panel?.type === 'details' ? place ? tasks.get(place.owner) : selected : undefined;
  const rows = shown && runRows(entries);
  const visible = shown && rows && (needsMe
    ? !needed || standsFor(shown.item.id, carriers(needed, entries).get(shown.item.id), rows.places, shown.placement.folded)
    : filter.includes(cardState(shown)) || rows.entries.find(e => e.item.id === shown.item.id)?.runs?.current.some(run => run.needs));
  const hidden = shown && !visible && (place ? 'Its task is hidden' : 'Hidden') + ' by the current task state filter.';
  const notice = problem ? <div role="alert">
    <span>{problem.message}</span>
    {problem.retry && <button onClick={problem.retry}>Retry</button>}
    <button aria-label="Dismiss" title="Dismiss" onClick={() => setProblem(undefined)}><Icon name="close" /></button>
  </div> : hidden && <p role="status">{hidden}</p>;

  return (
    <div onInputCapture={event => { if ((event.target as Element).closest('dialog:not(.topbar-sheet, .learning, .new-task, .task-search)') && !(event.target as Element).closest('[data-in-place]')) dirty.current = true; }} className="app" data-docked={docked || undefined} data-phone={phone || undefined} aria-busy={busy}>
      {removal && <SpaceRemoval spaces={spaces} view={removal === 'remove' ? view : undefined} tag={viewTag}
        close={() => { setRemoval(undefined); if (removal === 'remove') setPanel({ type: 'space-settings' }); }} done={id => {
          setRemoval(undefined);
          void refresh(id);
        }} />}
      <ChangeProvider view={view} revision={epoch} offerUndo={(text, seen) => setUndo({ text, action: { action: 'undo-seen', undo: seen } })}>
      <AgentSelection onCue={receiveCue} primary={primary} spaceId={space?.id}>
      <main>
        <TopBar
          spaces={spaces}
          space={space}
          entries={entries}
          bookmarks={bookmarks}
          ideas={ideas}
          viewTag={viewTag}
          trial={trial}
          filter={filter}
          needsMe={needsMe}
          busy={busy}
          disabled={disabled}
          gesturing={gesturing}
          phone={phone}
          modalOpen={modalOpen}
          drawerOpen={drawerOpen}
          machinesOpen={machinesOpen}
          activityOpen={activityOpen}
          inbox={{ needs: inbox.feed?.needs, open: inboxOpen, trigger: inboxButton,
            toggle: () => { if (leave()) { cameBack.current = undefined; setPanel(inboxOpen ? undefined : { type: 'inbox' }); } } }}
          machinesButton={machinesButton}
          activityButton={activityButton}
          overflowButton={overflowButton}
          onSelectSpace={id => { if (leave()) void refresh(id); }}
          onCreateSpace={parentSpaceId => leave() && setPanel({ type: 'create-space', parentSpaceId })}
          onRemovedSpaces={() => { if (leave()) { setPanel(undefined); setRemoval('restore'); } }}
          onSpaceSettings={() => leave() && setPanel({ type: 'space-settings' })}
          view={view}
          onVisit={visitFromBoard}
          onVisitAnywhere={visitAnywhere}
          onFilterChange={next => { setRestored({ epoch: restored.epoch }); setRelated(undefined);
            filterNeedsMe(next === 'needs-me');
            if (next !== 'needs-me') setFilter(next); }}
          workflow={workflow?.space === space?.id ? workflow?.id : undefined}
          onWorkflowClose={() => setWorkflow(undefined)}
          onWorkflow={afterWorkflow}
          onRefresh={() => refresh(space?.id, undefined, detailId)}
          onToggleMachines={() => leave() && setPanel(machinesOpen ? undefined : { type: 'machines' })}
          onToggleActivity={() => { if (leave()) { cameBack.current = undefined; setPanel(activityOpen ? undefined : { type: 'activity' }); } }}
          onAddItem={(kind, start) => {
            const from = panel?.type === 'details' ? panel.id : undefined;
            if (leave()) setPanel({ type: 'add', kind, from, start });
          }}
          onBoard={() => { if (leave()) setPanel(undefined); }}
        >
          {(!panel || drawerOpen) && notice}
          <div className="surface" onClick={event => {
            if (drawerOpen && event.target === event.currentTarget) setPanel(undefined);
          }}>
            {inboxOpen && <Inbox {...inbox} returnTo={cameBack.current} open={openFrom('inbox')} start={startFrom}
              changed={next => { if (next) setUndo(next); setEpoch(n => n + 1); }}
              close={() => { setPanel(undefined); inboxButton.current?.focus(); }} />}
            {panel?.type === 'activity' && space && <Activity spaces={spaces} space={space} returning={!!cameBack.current} open={openFrom('activity')}
              history={() => setPanel({ type: 'plan-history' })}
              close={() => { setPanel(undefined); (activityButton.current ?? overflowButton.current)?.focus(); }} />}
            {machinesOpen && <Machines close={() => { setPanel(undefined); (machinesButton.current ?? overflowButton.current)?.focus(); }} />}
            <div className="board" ref={board} inert={drawerOpen}>
              <AgentBadge entries={entries} />
              {space && <RemovalFade key={space.id} entries={entries} />}
              {entries.length ? <Canvas workers={view?.workers} prNodes={view?.prNodes} issueNodes={view?.issueNodes} camera={restored.camera} recordCamera={recordCamera} cue={cue} related={related} clearRelated={() => setRelated(undefined)} filter={filter} needsMe={needsMe} needed={needed} board={board} key={space!.id + ':' + focusId + ':' + restored.epoch} entries={entries} jump={jump}
                setGesturing={setGesturing}
                busy={disabled} dockedTask={docked ? detailId : undefined} open={selectCard} save={save} visit={visitFromBoard} /> :
                <div className="empty">
                  <Icon name="space" />
                  <h2>{busy ? 'Loading canvas…' : space ? 'This space is empty' : 'No space open'}</h2>
                  {!disabled && <button className="secondary" onClick={() => setPanel(space ? { type: 'add', kind: 'task' } : { type: 'create-space' })}>
                    {space ? 'Add an idea or task' : 'Create a space'}
                  </button>}
                </div>}
            </div>
          </div>
          {panel?.type === 'plan-history' && view && viewTag && <PlanHistory showLog={() => { cameBack.current = undefined; setPanel({ type: 'activity' }); }} key={viewTag} view={view} viewTag={viewTag}
            close={() => { setPanel(undefined); (activityButton.current ?? overflowButton.current)?.focus(); }}
            refresh={() => refresh(view.space.id)}
            jump={id => {
              setPanel(undefined);
              jump.current?.(id);
              requestAnimationFrame(() => document.getElementById('card-' + id)?.focus({ preventScroll: true }));
            }} />}
        </TopBar>
      </main>
      {panel?.type === 'add' && view && <NewTask spaces={spaces} view={view} kind={panel.kind} start={panel.start} created={created} close={closeNew}
        parent={newParent && { id: newParent.id, title: newParent.title }} />}
      {panel?.type === 'create-space' && <NewSpace spaces={spaces} parent={panel.parentSpaceId} close={closeSpace}
        created={async id => { setPanel(undefined); await refresh(id); }} />}
      {panel?.type === 'space-settings' && space && <SpaceSettings key={space.id} spaces={spaces} space={space} disabled={disabled} reload={reload} close={closeSpace}
        remove={viewTag ? () => { setPanel(undefined); setRemoval('remove'); } : undefined} />}
      {panel?.type === 'details' && <Sheet onWorkflow={afterWorkflow} docked={docked} leaveGuard={leaveGuard} spaces={spaces} key={selected?.item.id} panel={panel} view={view} entry={selected} disabled={disabled}
        notice={notice} explicit={explicit} refresh={() => refresh(space?.id, undefined, selected?.item.id)} reload={reload}
        startNow={!!selected && startFor.current === selected.item.id} cancelStart={() => { if (!busy) closePanel(); }}
        showRules={rules => { setPanel(shown => shown?.type === 'details' ? { ...shown, rules } : shown); if (rules) void reload(); }}
        visit={visit} showRelated={id => {
          setPanel(undefined);
          setRelated(id);
        }} close={() => { if (!busy) closePanel(); }} save={save} />}
      <UnsavedNotice shown={detailId} />
      {undo && <UndoNotice key={JSON.stringify(undo.action)} undo={undo} inPanel={inboxOpen}
        done={restored => {
          if (document.activeElement?.closest('.undo-notice'))
            (inboxOpen ? document.querySelector<HTMLElement>('.inbox') : overflowButton.current)?.focus({ preventScroll: true });
          setUndo(undefined);
          if (restored) setEpoch(n => n + 1);
        }} />}
      </AgentSelection>
      </ChangeProvider>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);

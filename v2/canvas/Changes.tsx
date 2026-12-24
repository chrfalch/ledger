import { createContext, useMemo, useId, useLayoutEffect, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Detail, Receipt, SeenUndo } from '../server/changes.js';
import type { SpaceView } from '../core/planning.js';
import { createPortal } from 'react-dom';
import { parseReference } from '../follow/reference.js';
import { ChangeVisual, PrIcon, PrReference } from './ChangeVisual';
import './changes.css';

type Entry = SpaceView['entries'][number];
type Group = { space: string; items: Receipt[] };
type Reference = Pick<Detail, 'label' | 'state' | 'draft'>;
type Snapshot = { references?: Reference[]; spaces: Group[]; details: Detail[] };
type OfferUndo = (text: string, undo: SeenUndo) => void;
const Context = createContext<{
  references: Reference[]; spaces: Group[]; marked: Map<string, string[]>; failed: boolean;
  clear: (group: Group) => Promise<SeenUndo | undefined>;
  offerUndo: OfferUndo;
}>({ references: [], spaces: [], marked: new Map(), failed: false, clear: async () => undefined, offerUndo: () => {} });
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

export function ChangeProvider({ view, children, revision = 0, offerUndo }: {
  view?: SpaceView; children: ReactNode; revision?: number; offerUndo: OfferUndo;
}) {
  const [references, setReferences] = useState<Reference[]>([]);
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
            const refs = result.references ?? [];
            setReferences(prev => JSON.stringify(prev) === JSON.stringify(refs) ? prev : refs);
            setSpaces(prev => JSON.stringify(prev) === JSON.stringify(result.spaces) ? prev : result.spaces);
            setFailed(false);
          }
        }
      } catch { if (!c.signal.aborted) setFailed(true); }
      if (!c.signal.aborted) timer = window.setTimeout(poll, 3000);
    }
    void poll();
    return () => { c.abort(); clearTimeout(timer); };
  }, [epoch, revision, view?.space.id]);

  async function clear(group: Group) {
    const result = await fetch('/api/changes/seen', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
      body: JSON.stringify(group), signal: AbortSignal.timeout(10000),
    });
    const body = result.ok ? await result.json() : undefined;
    if (!body?.seen) throw Error();
    refresh(n => n + 1);
    return body.undo as SeenUndo | undefined;
  }
  const marked = useMemo(() => {
    const marked = new Map<string, string[]>();
    const entries = new Map(view?.entries.map(e => [e.item.id,e]));
    for (const { task } of spaces.find(g => g.space === view?.space.id)?.items ?? []) {
      let current: string | undefined = task;
      while (current && entries.has(current)) {
        const ids = marked.get(current) ?? [];
        ids.push(task);
        marked.set(current, ids);
        // A run without a parent is listed on its owner.
        const entry: Entry | undefined = entries.get(current);
        current = entry?.item.parentId ?? entry?.run?.owner;
      }
    }
    return marked;
  }, [spaces, view]);
  return <Context.Provider value={{ references, spaces, marked, failed, clear, offerUndo }}>{children}</Context.Provider>;
}

// An event of a PR is one update, also when several tasks follow that PR.
const seenCount = ({ work, pr, attention }: SeenUndo) =>
  work.length + new Set(pr.map(([, cursor]) => cursor)).size + attention.length;

/** The row in More options. `done` closes the menu, so that the undo below it can be reached. */
export function SpaceUpdates({ space, done }: { space: SpaceView['space']; done: () => void }) {
  const { spaces, clear, failed, offerUndo } = useChanges();
  const group = spaces.find(g => g.space === space.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  if (!group && !failed) return null;
  const label = failed ? 'Changes temporarily unavailable' : 'Mark all as seen in ' + space.title;
  return <>
    <button type="button" className="overlay-item"
      aria-label={label} title={label} disabled={failed} aria-disabled={busy || undefined} onClick={async () => {
        // Still focusable meanwhile, so that Escape closes the menu.
        if (!group || busy) return;
        setBusy(true);
        try {
          const undo = await clear(group);
          done();
          const count = undo && seenCount(undo);
          if (count) offerUndo(count + (count === 1 ? ' update' : ' updates') + ' in ' + space.title + ' marked as seen', undo);
        } catch { setError(true); } finally { setBusy(false); }
      }}>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m2 12 5 5L18 6M11 16l2 2L23 8"/></svg>
      <span className="overlay-item-label">{failed ? label : 'Mark all as seen'}</span>
    </button>
    {error && <p className="mark-error" role="alert">Could not mark changes seen.</p>}
  </>;
}

export function PullLink({ url, icon, fallback }: { url: string; icon?: boolean; fallback?: ReactNode }) {
  const { references } = useChanges();
  let pr;
  try { pr = parseReference(url); } catch { return <>{fallback}</>; }
  const label = pr.repo + '#' + pr.number;
  const ref = references.find(r => r.label.toLowerCase() === label);
  return icon ? <PrIcon {...ref} /> : <PrReference {...ref} label={label} url={pr.url} />;
}

function ChildPreview({ space, task, allowLinks }: { space: string; task: string; allowLinks?: boolean }) {
  const [summary, setSummary] = useState<Detail[] | null>();
  const receipt = useChanges().spaces.find(g => g.space === space)?.items.find(i => i.task === task);
  const attention = receipt?.attention?.join(',');
  useEffect(() => {
    const c = new AbortController();
    load('/' + space + '/' + task, c.signal).then(({ details }) => {
      if (!c.signal.aborted) setSummary(details);
    }).catch(() => { if (!c.signal.aborted) setSummary(null); });
    return () => c.abort();
  }, [space, task, receipt?.work, receipt?.pr, attention]);
  if (!summary) return <small>{summary === null ? 'Open task to retry' : 'Loading…'}</small>;
  // Keep the current dependency reason visible alongside questions and external updates.
  const isAttention = (d: Detail) => d.kind === 'ready' || d.kind === 'blocked' || d.kind === 'decision';
  const last = [
    summary.findLast(isAttention),
    summary.findLast(d => !d.url && !isAttention(d)),
    summary.findLast(d => d.url && !d.issue),
    summary.findLast(d => d.issue),
  ].filter(d => !!d);
  return <small>{last.map(entry => <ChangeVisual key={entry.url ?? entry.kind}
    detail={entry} compact={!allowLinks || (!entry.issue && !entry.deliveryReason)} />)}
    {summary.length > last.length && <>+{summary.length - last.length} more</>}
    {!summary.length && 'No unseen changes'}
  </small>;
}

export function ChangeBadge({ space, tasks, titles }: {
  space: string; tasks: string[]; titles: Map<string, string>;
}) {
  const id = useId();
  const [mode, setMode] = useState<'hover' | 'pinned'>();
  const trigger = useRef<HTMLButtonElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const timer = useRef<number>(undefined);
  const cancel = () => clearTimeout(timer.current);
  function leave() {
    cancel();
    timer.current = window.setTimeout(() => setMode(m => m === 'hover' ? undefined : m), 180);
  }
  useLayoutEffect(() => {
    if (!mode) return;
    const box = tip.current!;
    const anchor = trigger.current!;
    function position() {
      const r = anchor.getBoundingClientRect();
      const below = innerHeight - r.bottom;
      box.style.left = Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, r.left)) + 'px';
      box.style.top = Math.max(8, below >= box.offsetHeight + 16 || below >= r.top
        ? Math.min(innerHeight - box.offsetHeight - 8, r.bottom + 8) : r.top - box.offsetHeight - 8) + 'px';
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(box);
    function dismiss() { setMode(undefined); }
    function outside(e: Event) {
      if (!anchor.contains(e.target as Node) && !box.contains(e.target as Node)) dismiss();
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        dismiss();
      }
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('wheel', outside, true);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', dismiss);
    return () => {
      observer.disconnect();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('wheel', outside, true);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', dismiss);
    };
  }, [mode]);
  useEffect(() => cancel, []);
  return <>
    <button type="button" className="change-dot nodrag nopan" ref={trigger}
      aria-label={'Preview changes · ' + tasks.length + (tasks.length === 1 ? ' task' : ' tasks')}
      aria-expanded={!!mode} aria-describedby={mode ? id : undefined}
      onPointerEnter={e => { if (e.pointerType === 'mouse') { cancel(); setMode(m => m ?? 'hover'); } }}
      onPointerLeave={leave} onFocus={e => { if (e.currentTarget.matches(':focus-visible')) setMode('hover'); }}
      onBlur={e => { if (!tip.current?.contains(e.relatedTarget)) setMode(undefined); }}
      onClick={e => { e.stopPropagation(); cancel(); setMode(m => m === 'pinned' ? undefined : 'pinned'); }}>
      {tasks.length}
    </button>
    {mode && createPortal(<div ref={tip} className="change-preview" id={id} role="tooltip"
      onPointerEnter={cancel} onPointerLeave={leave} onClick={e => e.stopPropagation()}>
      <strong>What’s new</strong>
      {tasks.slice(0, 3).map(task => <div key={task}><b>{titles.get(task) ?? task}</b>
        <ChildPreview space={space} task={task} allowLinks /></div>)}
      {tasks.length > 3 && <p>+{tasks.length - 3} other changed tasks</p>}
    </div>, document.body)}
  </>;
}

const parts: Record<string, string> = { head: 'commits', state: 'state', checks: 'checks', reviews: 'reviews', comments: 'comments', base: 'base branch' };

export function WhatsNew({ space, task, automatic, entries, visit, cards }: {
  /** Pull requests that the panel already shows the state of. */
  cards?: string[];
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
    {page?.details.map((entry,i) => {
      if (!entry.url || entry.issue || !cards?.includes(entry.label)) return <p key={i}><ChangeVisual detail={entry} eventsOnly /></p>;
      const changed = entry.changes?.flatMap(change => parts[change] ?? []) ?? [];
      return <p key={i}>{entry.label} {entry.kind === 'gap' ? 'could not be checked' : changed.length ? '· Changed: ' + changed.join(', ') : 'has new activity'}</p>;
    })}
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

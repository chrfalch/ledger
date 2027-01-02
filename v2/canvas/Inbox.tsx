import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Inbox as Feed, InboxAction, InboxRow } from '../server/inbox.js';
import { Ago } from './Ago';
import { changeInbox, loadInbox, recordCopy } from './api';
import { Icon } from './icons';
import { taskReference } from './reference';
import { useMediaQuery } from './TopBar';
import './inbox.css';

export type Undo = { text: string; action: InboxAction };
export type InboxTarget = { space: string; task: string; attempt?: { action: string; number: number } };

// Undefined until the first read. After a failure the last result stays.
export function useInbox(epoch: number, open: boolean) {
  const [feed, setFeed] = useState<Feed>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function poll() {
      try {
        if (document.hidden) return;
        const next = await loadInbox(AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        if (signal.aborted) return;
        setFeed(prev => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
        setFailed(false);
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted) timer = window.setTimeout(poll, 4000);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [epoch, open]);
  return { feed, failed };
}

const sections = [
  { key: 'needs', title: 'Needs you', verb: 'asked' },
  { key: 'ready', title: 'Ready to start', verb: 'Ready' },
  { key: 'stuck', title: 'Stuck', verb: 'reported' },
] as const;
type Kind = typeof sections[number]['key'];

export function Inbox({ feed, failed, returnTo, open, start, close, changed }: {
  feed?: Feed; failed: boolean; returnTo?: string;
  open: (target: InboxTarget) => void; close: () => void; changed: (undo?: Undo) => void;
  /** Opens the task with the Start sheet over it. */
  start: (target: InboxTarget) => void;
}) {
  const [tab, setTab] = useState<'todo' | 'everything'>('todo');
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState<{ task: string; text?: string }>();
  const phone = useMediaQuery('(max-width: 680px)');
  const panel = useRef<HTMLElement>(null);
  const titles = () => [...panel.current!.querySelectorAll<HTMLElement>('[data-inbox-row]')];
  // Where focus was, so that a row that disappears hands it to its neighbour.
  const place = useRef<number>(undefined);
  const started = useRef(false);
  const names = new Map(feed?.spaces.map(s => [s.id, s.title]));

  useLayoutEffect(() => {
    if (started.current) {
      // Only when the focused control is gone, so the keyboard still works.
      if (document.activeElement && document.activeElement !== document.body) return;
      const rows = titles();
      (place.current === undefined ? panel.current : rows[Math.min(place.current, rows.length - 1)] ?? panel.current)?.focus();
      return;
    }
    if (!feed && !failed) return panel.current?.focus();
    started.current = true;
    const rows = titles();
    (rows.find(row => row.dataset.inboxRow === returnTo) ?? rows[0] ?? panel.current)?.focus();
  }, [feed, failed, tab]);

  function keys(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      return close();
    }
    const target = event.target as HTMLElement;
    const step = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity }[event.key];
    if (step === undefined || target.closest('textarea')) return;
    const rows = titles();
    if (!rows.length) return;
    event.preventDefault();
    const row = target.closest('li')?.querySelector<HTMLElement>('[data-inbox-row]');
    const at = row ? rows.indexOf(row) : -1;
    const next = rows[Math.max(0, Math.min(rows.length - 1, at + step))];
    next.focus({ preventScroll: true });
    next.closest('li')!.scrollIntoView({ block: 'nearest' });
  }

  async function act(key: string, action: InboxAction, text: string) {
    setBusy(key);
    try {
      const { undo } = await changeInbox(action);
      setError(undefined);
      changed(undo && { text, action: undo });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update the inbox.');
      changed();
    } finally { setBusy(undefined); }
  }

  async function copy(row: InboxRow) {
    const text = taskReference(row.space, { id: row.task, title: row.name ?? row.title, revision: row.revision });
    // Recorded either way: the fallback box selects the text when it is focused. @ref LLP 0026#copy-events
    recordCopy(row.space, row.task, 'copy for agent in the inbox');
    try {
      await navigator.clipboard.writeText(text);
      setCopied({ task: row.task });
    } catch { setCopied({ task: row.task, text }); }
  }

  const todo = feed ? feed.needs.length + feed.ready.length + feed.stuck.length : 0;
  function Row(row: InboxRow, kind: Kind, verb: string) {
    const { space, task, title, done } = row;
    const label = kind === 'needs' ? 'Done' : 'Dismiss';
    // A start has its own row beside the other requests of its task.
    const key = [space, task, row.attempt ? 'start' : kind].join('-');
    return <li key={key} className="inbox-row" data-kind={kind}>
      <span className="inbox-dot" aria-hidden="true" />
      <div className="inbox-copy">
        <button type="button" className="inbox-title" data-inbox-row={task} aria-describedby={'inbox-why-' + key}
          onClick={() => open(row)}>{title}</button>
        <p id={'inbox-why-' + key}>{row.step && row.step + ' · '}{row.why}{row.more ? ` and ${row.more} more` : ''}</p>
        {row.also?.map(other => <p key={other.task + other.why}>Also: <button type="button" className="inbox-link inbox-also"
          onClick={() => open({ space, task: other.task })}>{other.title} · {other.why}</button></p>)}
        {copied?.task === task && copied.text && <textarea aria-label="T3 reference" readOnly rows={4} value={copied.text}
          onFocus={event => event.currentTarget.select()} />}
      </div>
      <small className="inbox-meta">{names.get(space) ?? space}{(row.by || row.at) && ' · '}
        {!phone && (row.observed ? row.by ? row.by + ' · ' : '' : row.by ? row.by + ' ' + verb + ' ' : row.at ? verb + ' ' : '')}{row.at && <Ago at={row.at} />}</small>
      <div className="inbox-actions">
        {done && <button type="button" className="inbox-done" disabled={!!busy} aria-label={label + ': ' + title}
          title={kind === 'needs' ? 'Mark this request done. Agents can see it.' : 'Remove this from the inbox'}
          onClick={() => void act(task, { action: 'done', space, task, ...done } as InboxAction, kind === 'needs' ? 'Marked done' : 'Dismissed')}>{label}</button>}
        {kind === 'ready' && row.start && <button type="button" className="primary" aria-label={'Start: ' + title}
          title="Opens the Start sheet. Nothing starts until you press Start there." onClick={() => start(row)}>{phone ? 'Start' : 'Start…'}</button>}
        {row.attempt && (row.attempt.reason === 'mode not confirmed' || row.attempt.reason === 'no arrival') && <button type="button" className="inbox-done"
          disabled={!!busy} aria-label={(row.attempt.reason === 'no arrival' ? 'Done: ' : 'Accept the mode: ') + title}
          title={row.attempt.reason === 'no arrival' ? 'Mark the missing report as done' : "Accept the agent's mode"}
          onClick={() => void act(task, { action: row.attempt!.reason === 'no arrival' ? 'no-arrival-done' : 'accepted-mode', space, task,
            attempt: { action: row.attempt!.action, number: row.attempt!.number } }, row.attempt!.reason === 'no arrival' ? 'Marked done' : 'Mode accepted')}>
          {row.attempt.reason === 'no arrival' ? 'Done' : 'Accept'}</button>}
        {kind === 'ready' ? <button type="button" className="secondary" aria-label={'Copy for agent: ' + title} onClick={() => void copy(row)}>
          {copied?.task === task && !copied.text ? 'Copied' : phone ? 'Copy' : 'Copy for agent'}</button> :
          row.thread ? <a className={'button ' + (kind === 'needs' ? 'primary' : 'secondary')} href={row.thread} target="_blank" rel="noreferrer"
            aria-label={'Open thread: ' + title}>Open thread</a> :
          row.attempt ? <button type="button" className={kind === 'needs' ? 'primary' : 'secondary'} aria-label={'Open the attempt: ' + title}
            onClick={() => open({ space, task, attempt: { action: row.attempt!.action, number: row.attempt!.number } })}>Open the attempt</button> :
          row.pull ? <a className={'button ' + (kind === 'needs' ? 'primary' : 'secondary')} href={row.pull.url} target="_blank" rel="noreferrer"
            title={row.pull.label} aria-label={'Open PR ' + row.pull.label + ': ' + title}>Open PR</a> :
          <button type="button" className="secondary" aria-label={'Open task: ' + title} onClick={() => open(row)}>Open task</button>}
      </div>
    </li>;
  }

  const count = feed?.count ?? 0;
  const seen = !!count && <button type="button" className="inbox-link" disabled={!!busy}
    title="Mark these updates as seen in all spaces" onClick={() => void act('seen', { action: 'seen', spaces: feed!.receipts },
      count + (count === 1 ? ' update' : ' updates') + ' marked seen')}>Mark seen</button>;
  return <aside className="drawer inbox" ref={panel} tabIndex={-1} aria-labelledby="inbox-heading" onKeyDown={keys}
    onFocus={event => {
      const row = event.target.closest('li')?.querySelector<HTMLElement>('[data-inbox-row]');
      place.current = row ? titles().indexOf(row) : undefined;
    }}>
    <header>
      <div className="inbox-heading"><h2 id="inbox-heading">Inbox</h2><span className="inbox-scope">All spaces</span></div>
      <div className="inbox-tabs" role="group" aria-label="Show">
        <button type="button" aria-pressed={tab === 'todo'} onClick={() => setTab('todo')}>To do</button>
        <button type="button" aria-pressed={tab === 'everything'} onClick={() => setTab('everything')}>Everything</button>
      </div>
      <button type="button" title="Close inbox" aria-label="Close inbox" onClick={close}><Icon name="close" /></button>
    </header>
    <div className="drawer-body">
      {(error || failed) && <p className="inbox-error" role="alert">{error ?? (feed ? 'Could not refresh. This is the last result.' : 'The inbox is unavailable. Retrying…')}</p>}
      {!feed ? !failed && <p className="inbox-empty" role="status">Loading…</p> : tab === 'todo' ? <>
        {!todo && <div className="inbox-empty"><Icon name="inbox" /><h3>Nothing needs you</h3>
          <p>Agents put a task here when they need you to do or decide something.</p></div>}
        {sections.map(({ key, title, verb }) => !!feed[key].length && <section key={key} aria-labelledby={'inbox-' + key}>
          <h3 id={'inbox-' + key}>{title} · {feed[key].length}</h3>
          <ul>{feed[key].map(row => Row(row, key, verb))}</ul>
        </section>)}
      </> : !count ? <div className="inbox-empty"><Icon name="inbox" /><h3>No unread updates</h3></div> :
        <ul className="inbox-updates">{feed.updates.map(({ space, task, title, at, lines }) => <li key={space + '/' + task} className="inbox-row">
          <div className="inbox-copy">
            <button type="button" className="inbox-title" data-inbox-row={task} onClick={() => open({ space, task })}>{title}</button>
            {lines.map(line => <p key={line.text}>{line.url ? <a href={line.url} target="_blank" rel="noreferrer">{line.text}</a> : line.text}</p>)}
          </div>
          <small className="inbox-meta">{names.get(space) ?? space}{at && <> · <Ago at={at} /></>}</small>
        </li>)}</ul>}
    </div>
    {!!count && <footer>
      <span>{count} {tab === 'todo' ? 'other ' : 'unread '}{count === 1 ? 'update' : 'updates'}</span>
      {tab === 'todo' && <button type="button" className="inbox-link" onClick={() => setTab('everything')}>Show</button>}
      {seen}
    </footer>}
    <span className="sr-only" role="status">{copied && !copied.text ? 'Reference copied.' : ''}</span>
  </aside>;
}

export function InboxButton({ count, phone, disabled, trigger, ...rest }: {
  count: number; phone: boolean; disabled: boolean; trigger: React.RefObject<HTMLButtonElement | null>; onClick: () => void;
  'aria-expanded'?: boolean; 'aria-current'?: 'page';
}) {
  return <button type="button" ref={trigger} className={phone ? undefined : 'topbar-btn drawer-toggle'} title="Inbox"
    aria-label={count ? 'Inbox, ' + count + (count === 1 ? ' task needs you' : ' tasks need you') : 'Inbox'}
    disabled={disabled} {...rest}>
    <Icon name="inbox" /><span>Inbox</span>{!!count && <b className="inbox-count" aria-hidden="true">{count > 99 ? '99+' : count}</b>}
  </button>;
}

// One undo at a time, for the inbox and for "Mark all as seen". It stays long
// enough to read, and waits while the pointer or focus is on it.
export function UndoNotice({ undo, inPanel, done }: { undo: Undo; inPanel: boolean; done: (restored: boolean) => void }) {
  const [held, setHeld] = useState(false);
  const [state, setState] = useState<'busy' | 'failed'>();
  const finish = useRef(done);
  finish.current = done;
  useEffect(() => {
    if (held || state) return;
    const timer = window.setTimeout(() => finish.current(false), 20_000);
    return () => clearTimeout(timer);
  }, [undo, held, state]);
  return <div className="undo-notice" data-in-panel={inPanel || undefined} role="status"
    onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)}
    onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
    <span>{state === 'failed' ? 'Could not undo. Try again.' : undo.text}</span>
    <button type="button" className="inbox-link" aria-disabled={state === 'busy' || undefined} onClick={async () => {
      // Still focusable meanwhile, so that focus can move on when the notice goes.
      if (state === 'busy') return;
      setState('busy');
      try { await changeInbox(undo.action); done(true); } catch { setState('failed'); }
    }}>Undo</button>
    <button type="button" title="Dismiss" aria-label="Dismiss" onClick={() => done(false)}><Icon name="close" /></button>
  </div>;
}

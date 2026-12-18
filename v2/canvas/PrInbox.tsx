import { useEffect, useRef, useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import { parseReference } from '../follow/reference.js';
import './pr-inbox.css';

type Update = {
  cursor: number;
  url: string;
  kind: 'observe' | 'gap' | 'reconnect';
  at: number;
  state: 'open' | 'closed' | 'merged' | null;
  head: string | null;
  changes?: string[];
  checks: string | null;
  tasks: string[];
};
type Page = { unread: number; cursor: number; items: Update[] };

async function request(path: string, signal: AbortSignal, options?: RequestInit) {
  const response = await fetch(path, {
    ...options, cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (!response.ok) throw Error('PR inbox unavailable');
  return response.json();
}

// Keep the request alive when the overlay switches between popover and phone sheet.
export function usePrInbox(open: boolean) {
  const session = useRef<AbortController | null>(null);
  const [page, setPage] = useState<Page>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function load(signal: AbortSignal, previous?: Page) {
    setBusy(true);
    setError('');
    try {
      const next: Page = await request('/api/pr-inbox?after=' + (previous?.cursor ?? 0), signal);
      if (!signal.aborted) setPage({ ...next, items: [...(previous?.items ?? []), ...next.items] });
    } catch {
      if (!signal.aborted) setError('Could not load updates.');
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    session.current = controller;
    void load(controller.signal);
    return () => {
      controller.abort();
      setPage(undefined);
      setError('');
    };
  }, [open]);

  async function markRead(cursor: number) {
    const signal = session.current!.signal;
    setBusy(true);
    setError('');
    try {
      const result = await request('/api/pr-inbox/read', signal, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
        body: JSON.stringify({ cursor }),
      });
      if (result.read !== true || result.cursor !== cursor) throw Error('Unconfirmed read');
      if (!signal.aborted && page) setPage({
        ...page, unread: page.unread - 1, items: page.items.filter(item => item.cursor !== cursor),
      });
    } catch {
      if (!signal.aborted) setError('Could not mark update as read.');
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  return { page, busy, error, markRead, loadMore: () => load(session.current!.signal, page) };
}

function PullLink({ url }: { url: string }) {
  try {
    const pull = parseReference(url);
    return <a href={pull.url} target="_blank" rel="noopener noreferrer">{pull.repo}#{pull.number}</a>;
  } catch {
    return <span>Invalid PR link</span>;
  }
}

const labels = { observe: 'Updated', gap: 'Observation gap', reconnect: 'Reconnected' };

export function PrInbox({ inbox, dismiss, entries, disabled, onVisit }: {
  dismiss: () => void;
  inbox: ReturnType<typeof usePrInbox>;
  entries: SpaceView['entries'];
  disabled: boolean;
  onVisit: (id: string) => void;
}) {
  const { page, busy, error, markRead, loadMore } = inbox;
  const summary = useRef<HTMLParagraphElement>(null);
  const tasks = new Map(entries.filter(({ item }) => item.kind === 'task').map(({ item }) => [item.id, item.title]));
  return (
    <>
      <TaskUpdates dismiss={dismiss} />
      <strong>Pull requests</strong>
      <p ref={summary} tabIndex={-1} className="pr-summary" role="status">
        {page ? page.unread + ' unread' : busy && 'Loading updates…'}
      </p>
      {error && <p role="alert">{error}</p>}
      {page?.unread === 0 && <p className="overlay-empty">No unread PR updates.</p>}
      {page?.items.map(update => (
        <article key={update.cursor}>
          <strong><PullLink url={update.url} /></strong>
          <p>{labels[update.kind]}{update.changes?.length ? ' · ' + update.changes.join(', ') : ''}{update.state && (update.kind === 'gap' ? ' · Last known ' : ' · ') + update.state}</p>
          {update.head && <code title={update.head}>{update.head.slice(0, 8)}</code>}
          {update.checks && <p>Checks · {update.checks}</p>}
          <small>Recorded {new Date(update.at).toLocaleString()}</small>
          <div className="pr-actions">
            {update.tasks.map(id => tasks.has(id)
              ? <button key={id} type="button" disabled={disabled} onClick={() => onVisit(id)}>{tasks.get(id)}</button>
              : <span key={id}>{id}</span>)}
            <button type="button" disabled={busy} onClick={() => {
              summary.current?.focus();
              void markRead(update.cursor);
            }}>Mark read</button>
          </div>
        </article>
      ))}
      {(!page ? error : page.items.length < page.unread) && (
        <button type="button" disabled={busy} onClick={() => {
          summary.current?.focus({ preventScroll: true });
          void loadMore();
        }}>{page ? 'Load more' : 'Retry'}</button>
      )}
    </>
  );
}

type TaskPage = {
  unread: number; questions: number; total: number; cursor: number;
  items: { cursor: number; space: string; task: string; kind: string; message: string; seen: number }[];
};

function TaskUpdates({ dismiss }: { dismiss: () => void }) {
  const [page, setPage] = useState<TaskPage>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const session = useRef<AbortController | null>(null);
  async function load(previous?: TaskPage, mark?: number) {
    const signal = session.current!.signal;
    setBusy(true);
    setError(false);
    try {
      if (mark) await request('/api/work-inbox/read', signal, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
        body: JSON.stringify({ cursor: mark }),
      });
      const result: TaskPage = await request('/api/work-inbox?after=' + (previous?.cursor ?? 0), signal);
      if (!signal.aborted) setPage({ ...result, items: [...(previous?.items ?? []), ...result.items] });
    } catch {
      if (!signal.aborted) setError(true);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    void load();
    return () => controller.abort();
  }, []);
  if (error) return <p role="alert">Task updates unavailable. <button onClick={() => void load()}>Retry</button></p>;
  if (!page?.total) return null;
  return <section>
    <strong>Tasks · {page.unread} unread · {page.questions} unanswered</strong>
    {page.items.map(n => <article key={n.cursor}>
      <strong>{n.kind === 'question' ? 'Question' : n.kind === 'ready' ? 'Ready' : 'Instruction'}</strong>
      <p>{n.message}</p>
      <div className="pr-actions">
        <a onClick={dismiss} href={'#' + encodeURIComponent(n.space) + '?task=' + encodeURIComponent(n.task)}>{n.space} / {n.task}</a>
        {!n.seen && <button disabled={busy} onClick={() => void load(undefined, n.cursor)}>Mark read</button>}
      </div>
    </article>)}
    {page.items.length < page.total && <button disabled={busy} onClick={() => void load(page)}>More tasks</button>}
  </section>;
}

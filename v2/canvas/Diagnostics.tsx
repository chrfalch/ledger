import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { reviewContext } from './progress';
import type { SpaceView } from '../core/planning.js';
import type { LogLine } from '../server/changes.js';
import { PrReference } from './ChangeVisual';
import { Icon } from './icons';
import './diagnostics.css';

const lineHeight = 26;
const overscan = 6;

type Health = { status: 'healthy' | 'limited' | 'error' | 'stale'; at: number;
  nextAt: number; requestsHour: number; budgetHour: number };
type Feed = { lines: LogLine[]; unavailable: string[]; observer?: Health | null };

function ObserverLine({ health }: { health: Health | null }) {
  const state = health?.status ?? 'offline';
  const summary = 'PR observer · ' + state + (health
    ? ' · ' + health.requestsHour + '/' + health.budgetHour + ' host requests this hour' +
      (state === 'stale' ? ' · last report ' + new Date(health.at).toLocaleString()
        : ' · next pass ' + new Date(health.nextAt).toLocaleTimeString())
    : '');
  return <div title={summary} style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
    paddingInline: 12, color: state === 'healthy' ? '#79e2bf' : '#ffd08b' }}>{summary}</div>;
}

function message(row: LogLine) {
  if (row.source !== 'Plan' && row.source !== 'Space') return row.text;
  return row.text.replace(/^./, first => first.toUpperCase())
    .replace(/ · r(?=\d)/, ' · ' + row.source + ' r');
}

function describeOverflow(row: HTMLDivElement) {
  const message = row.querySelector('.log-message')!;
  if (message.scrollWidth > message.clientWidth) {
    row.title = Array.from(row.children, child => (child as HTMLElement).innerText.trim()).join(' · ');
  } else row.removeAttribute('title');
}

export function Diagnostics({ space, entries, history, close, covered, inspect }: {
  entries: SpaceView['entries']; space: string; inspect: (task: string) => boolean; history: () => void; close: () => void; covered: boolean;
}) {
  const [feed, setFeed] = useState<Feed>();
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [following, follow] = useState(true);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      try {
        if (document.hidden) return;
        const res = await fetch('/api/spaces/' + space + '/diagnostics', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]), cache: 'no-store',
        });
        if (!res.ok) throw Error();
        const next: Feed = await res.json();
        if (!Array.isArray(next.lines) || !Array.isArray(next.unavailable)) throw Error();
        // Historical journals have separate sequence numbers. Append arrivals in
        // discovery order and drop anything no longer visible in this space.
        setFeed(old => {
          if (!old) return next;
          const current = new Map(next.lines.map(row => [row.key, row]));
          const lines: LogLine[] = [];
          for (const { key } of old.lines) {
            const row = current.get(key);
            if (row) lines.push(row);
            current.delete(key);
          }
          return { ...next, lines: lines.concat([...current.values()]) };
        });
        setFailed(false);
      } catch { if (!controller.signal.aborted) setFailed(true); }
      finally { if (!controller.signal.aborted) timer = window.setTimeout(refresh, 2000); }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [space]);
  const filter = query.trim().toLowerCase();
  const lines = useMemo(() => {
    if (!feed) return;
    const review = reviewContext(entries);
    return feed.lines.map(row => {
      const detail = review(row);
      return detail ? { ...row, text: row.text + ' · ' + detail } : row;
    });
  }, [feed, entries]);
  const rows = useMemo(() => !filter ? lines : lines?.filter(row =>
    [row.source, row.text, row.pull?.label, ...row.tasks.flatMap(t => [t.title, t.id])]
      .join(' ').toLowerCase().includes(filter)), [lines, filter]);
  const [height, setHeight] = useState(0);
  const [first, setFirst] = useState(0);
  const previous = useRef({ rows, filter });
  useLayoutEffect(() => {
    const el = list.current!;
    const observer = new ResizeObserver(() => setHeight(el.clientHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = list.current!;
    const old = previous.current;
    if (following) el.scrollTop = el.scrollHeight;
    else if (filter !== old.filter) el.scrollTop = 0;
    else if (rows && old.rows && rows !== old.rows) {
      // Keep the same entry in view when the server retires older events.
      const index = Math.floor(el.scrollTop / lineHeight);
      const key = old.rows[index]?.key;
      const next = rows.findIndex(row => row.key === key);
      if (next >= 0) el.scrollTop += (next - index) * lineHeight;
    }
    previous.current = { rows, filter };
    setFirst(Math.floor(el.scrollTop / lineHeight));
  }, [rows, filter, following, height]);
  const count = rows?.length ?? 0;
  const start = Math.min(count, Math.max(0, first - overscan));
  const end = first + Math.ceil(height / lineHeight) + overscan + 1;
  return <section className="diagnostics" aria-label="Space activity log" inert={covered}
    onKeyDown={e => { if (e.key === 'Escape') close(); }}>
    <div className="log-tools">
      <strong>Live log</strong>
      <button onClick={history}>Plan history</button>
      <input type="search" aria-label="Filter activity" placeholder="Filter…" value={query}
        onChange={e => setQuery(e.target.value)} />
      <button aria-pressed={following} onClick={() => follow(!following)}>{following ? 'Pause scroll' : 'Latest'}</button>
      <button autoFocus aria-label="Close activity" onClick={close}><Icon name="close" /></button>
    </div>
    {!failed && feed?.observer !== undefined && <ObserverLine health={feed.observer} />}
    {failed && <div role="status">Activity unavailable · retrying…</div>}
    {!!feed?.unavailable.length && <div role="status">{feed.unavailable.join(', ')} unavailable · retrying…</div>}
    <div ref={list} className="log-lines" tabIndex={0} onScroll={e => {
      const el = e.currentTarget;
      setFirst(Math.floor(el.scrollTop / lineHeight));
      if (el.scrollHeight - el.clientHeight - el.scrollTop > 12) follow(false);
    }}>
      {!failed && (!rows ? 'Loading…' : !rows.length ? filter ? 'No matching activity.' : 'No activity yet.' : null)}
      <div role="list" style={{ height: count * lineHeight, paddingTop: start * lineHeight }}>
        {rows?.slice(start, end).map((row, i) => <div className="log-line" role="listitem"
          aria-posinset={start + i + 1} aria-setsize={rows.length}
          style={{ height: lineHeight }} key={row.key} data-source={row.source}
          onMouseEnter={event => describeOverflow(event.currentTarget)}
          onFocus={event => describeOverflow(event.currentTarget)}>
          <span title={row.at === undefined ? 'Journal sequence' : new Date(row.at).toLocaleString()}>
            {row.at !== undefined ? new Date(row.at).toLocaleTimeString([], { hour12: false }) :
              row.sequence ? '#' + row.sequence : '—'}
          </span>
          <div className="log-message">
            {row.source === 'Agent' ? <span className="log-agent" role="img" aria-label="Reported by"><Icon name="agent" /></span>
              : row.pull ? <PrReference {...row.pull} /> : row.source === 'Work' && <b>Work</b>}
            {' '}{message(row)}
            {row.tasks.map(task => <a key={task.id} title={task.id}
              onClick={e => {
                if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && inspect(task.id)) e.preventDefault();
              }} href={'#' + space + '?task=' + encodeURIComponent(task.id)}>{' '}{task.title}</a>)}
          </div>
        </div>)}
      </div>
    </div>
  </section>;
}

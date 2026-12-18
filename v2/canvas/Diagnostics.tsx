import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { LogLine } from '../server/changes.js';
import { PrReference } from './ChangeVisual';
import { Icon } from './icons';
import './diagnostics.css';

type Feed = { lines: LogLine[]; unavailable: string[] };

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

export function Diagnostics({ space, history, close, covered, inspect }: {
  space: string; inspect: (task: string) => boolean; history: () => void; close: () => void; covered: boolean;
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
  useLayoutEffect(() => {
    if (following && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [feed, following, query]);
  const filter = query.trim().toLowerCase();
  const rows = feed?.lines.filter(row => [row.source, row.text, row.pull?.label,
    ...row.tasks.flatMap(t => [t.title,t.id])].join(' ').toLowerCase().includes(filter));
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
    {failed && <div role="status">Activity unavailable · retrying…</div>}
    {!!feed?.unavailable.length && <div role="status">{feed.unavailable.join(', ')} unavailable · retrying…</div>}
    <div ref={list} className="log-lines" tabIndex={0} onScroll={e => {
      const el = e.currentTarget;
      if (el.scrollHeight - el.clientHeight - el.scrollTop > 12) follow(false);
    }}>
      {!failed && (!rows ? 'Loading…' : !rows.length ? filter ? 'No matching activity.' : 'No activity yet.' : null)}
      {rows?.map(row => <div className="log-line" key={row.key} data-source={row.source}
        onMouseEnter={event => describeOverflow(event.currentTarget)}
        onFocus={event => describeOverflow(event.currentTarget)}>
        <span title={row.at === undefined ? 'Journal sequence' : new Date(row.at).toLocaleString()}>
          {row.at !== undefined ? new Date(row.at).toLocaleTimeString([], { hour12: false }) :
            row.sequence ? '#' + row.sequence : '—'}
        </span>
        <div className="log-message">
          {row.source === 'Agent' ? <span className="log-agent" role="img" aria-label="Agent"><Icon name="agent" /></span>
            : row.pull ? <PrReference {...row.pull} /> : row.source === 'Work' && <b>Work</b>}
          {' '}{message(row)}
          {row.tasks.map(task => <a key={task.id} title={task.id}
            onClick={e => {
              if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && inspect(task.id)) e.preventDefault();
            }} href={'#' + space + '?task=' + encodeURIComponent(task.id)}>{' '}{task.title}</a>)}
        </div>
      </div>)}
    </div>
  </section>;
}

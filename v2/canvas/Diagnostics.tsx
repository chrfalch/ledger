import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LogLine } from '../server/changes.js';
import type { Part } from './Activity';
import { loadLog, type Log, type ObserverHealth } from './api';
import { LogIcon, LogTime } from './LogColumns';
import { PrReference } from './ChangeVisual';
import { left, useKeepPlace } from './keepPlace';
import './diagnostics.css';

function ObserverLine({ health }: { health: ObserverHealth | null }) {
  const state = health?.status ?? 'offline';
  return <div className="log-note" data-ok={state === 'healthy' || undefined}>{'PR observer · ' + state + (health
    ? ' · ' + health.requestsHour + '/' + health.budgetHour + ' host requests this hour' +
      (state === 'stale' ? ' · last report ' + new Date(health.at).toLocaleString()
        : ' · next pass ' + new Date(health.nextAt).toLocaleTimeString())
    : '')}</div>;
}

function message(row: LogLine) {
  if (row.source !== 'Plan' && row.source !== 'Space') return row.text;
  return row.text.replace(/^./, first => first.toUpperCase())
    .replace(/ · r(?=\d)/, ' · ' + row.source + ' r');
}

// Historical journals have separate sequence numbers. Append arrivals in
// discovery order and drop anything that is no longer visible.
function merge(old: Log | undefined, next: Log): Log {
  if (!old) return next;
  const current = new Map(next.lines.map(row => [row.key, row]));
  const lines: LogLine[] = [];
  for (const { key } of old.lines) {
    const row = current.get(key);
    if (row) lines.push(row);
    current.delete(key);
  }
  return { ...next, lines: lines.concat([...current.values()]) };
}

type Shown = { log?: Log; query: string };

/** Everything that Ledger recorded, as a log with the newest line last. */
export function Diagnostics({ only, names, returning, open, history }: Part & { history: () => void }) {
  const [kept] = useState(() => returning && left.current?.only === only ? left.current : undefined);
  const [log, setLog] = useState((kept?.shown as Shown | undefined)?.log);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState((kept?.shown as Shown | undefined)?.query ?? '');
  // Coming back from a task keeps the line that it was opened from.
  const [following, follow] = useState(!kept);
  const list = useRef<HTMLDivElement>(null);
  const remember = useKeepPlace(list);
  useLayoutEffect(() => {
    if (!kept) return;
    list.current!.scrollTop = kept.top;
    remember();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    let last = '';
    async function refresh() {
      try {
        if (document.hidden) return;
        const next = await loadLog(only, controller.signal);
        setFailed(false);
        const text = JSON.stringify(next);
        if (text !== last) setLog(old => merge(old, next));
        last = text;
      } catch { if (!controller.signal.aborted) setFailed(true); }
      // Reading every space is more work than reading one.
      finally { if (!controller.signal.aborted) timer = window.setTimeout(refresh, only ? 2000 : 5000); }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [only]);
  const filter = query.trim().toLowerCase();
  const rows = useMemo(() => !filter ? log?.lines : log?.lines.filter(row =>
    [row.source, row.text, row.pull?.label, !only && names.get(row.space), ...row.tasks.flatMap(t => [t.title, t.id])]
      .join(' ').toLowerCase().includes(filter)), [log, filter]);
  useLayoutEffect(() => {
    if (!following) return;
    const el = list.current!;
    const end = () => { el.scrollTop = el.scrollHeight; remember(); };
    end();
    const observer = new ResizeObserver(end);
    observer.observe(el);
    return () => observer.disconnect();
  }, [rows, following]);
  return <section className="diagnostics" aria-label="Raw log">
    <div className="log-tools">
      <input type="search" aria-label="Filter activity" placeholder="Filter…" value={query}
        onChange={e => setQuery(e.target.value)} />
      <button type="button" aria-pressed={following} onClick={() => follow(!following)}>{following ? 'Pause scroll' : 'Latest'}</button>
      <button type="button" title="Changes of the plan in this space" onClick={history}>Plan history</button>
    </div>
    {!failed && log?.observer !== undefined && <ObserverLine health={log.observer} />}
    {failed && <div className="log-note" role="status">Activity unavailable · retrying…</div>}
    {!!log?.unavailable.length && <div className="log-note" role="status">{log.unavailable.join(', ')} unavailable · retrying…</div>}
    <div ref={list} className="log-lines" tabIndex={0} onScroll={e => {
      const el = e.currentTarget;
      remember();
      if (el.scrollHeight - el.clientHeight - el.scrollTop > 12) follow(false);
    }}>
      {!failed && !rows?.length && <p>{!rows ? 'Loading…' : filter ? 'No matching activity.' : 'No activity yet.'}</p>}
      <div role="list">
        {rows?.map(row => <div className="log-line" role="listitem" key={row.key} data-key={row.key} data-source={row.source}>
          <LogTime at={row.at} sequence={row.sequence} />
          <LogIcon row={row} />
          <div className="log-message">
            {!only && <span className="log-space">{names.get(row.space) ?? row.space} · </span>}
            {row.pull && !row.pull.issue ? <PrReference {...row.pull} hideIcon hideState={!row.pull.kind} />
              : row.pull ? <a href={row.pull.url} target="_blank" rel="noopener noreferrer">{row.pull.label}</a>
                : row.source === 'Work' && <b>Work</b>}
            {' '}{message(row)}
            {row.tasks.map(task => <span key={task.id}>{' '}<a title={task.id} data-open={row.key + ' ' + task.id}
              onClick={e => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                left.current = { only, from: row.key + ' ' + task.id, top: list.current!.scrollTop, shown: { log, query } satisfies Shown };
                open({ space: task.space, task: task.id });
              }} href={'#' + task.space + '?task=' + encodeURIComponent(task.id)}>{task.title}</a></span>)}
          </div>
        </div>)}
      </div>
    </div>
  </section>;
}

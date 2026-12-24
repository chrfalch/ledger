import { useEffect, useState } from 'react';
import type { ActivityPage, SpaceView } from '../core/planning.js';
import { describe, relatedId } from './PlanHistory';
import { readCheckpoint, writeCheckpoint } from './activity-checkpoint';

export type HistoryTarget = {
  space: string; task: string; entries: SpaceView['entries']; visit: (id: string) => void;
};

export function TreeHistory({ space, task, entries, visit, since }: HistoryTarget & { since: boolean }) {
  const key = 'tree.' + space + '.' + task;
  const [checkpoint] = useState(() => readCheckpoint(key));
  const [events, setEvents] = useState<ActivityPage['entries']>([]);
  const [before, setBefore] = useState<number>();
  const [next, setNext] = useState<number | null>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [saved, setSaved] = useState(true);
  useEffect(() => {
    const c = new AbortController();
    const url = '/api/spaces/' + space + '/items/' + task + '/updates/tree';
    void fetch(url + (before ? '?before=' + before : ''), {
      signal: AbortSignal.any([c.signal, AbortSignal.timeout(10000)]), cache: 'no-store',
    }).then(async response => {
      if (!response.ok) throw Error();
      const page: ActivityPage = await response.json();
      if (!Array.isArray(page?.entries)) throw Error();
      if (c.signal.aborted) return;
      const cutoff = since ? checkpoint ?? 0 : 0;
      const shown = page.entries.filter(e => e.sequence > cutoff);
      setEvents(old => before ? [...old, ...shown] : shown);
      setNext(shown.length === page.entries.length && (page.nextBefore ?? 0) > cutoff + 1 ? page.nextBefore! : null);
      if (!before && since && shown.length) setSaved(writeCheckpoint(key, shown[0].sequence) !== null);
    }).catch(() => { if (!c.signal.aborted) setFailed(true); });
    return () => c.abort();
  }, [space, task, key, checkpoint, before, since, retry]);
  const titles = new Map(entries.map(e => [e.item.id, e.item.title]));
  return <>
    <small>{since ? checkpoint === null ? 'First visit on this browser. Showing available plan changes.' :
      'Plan changes since you last opened this view on this browser.' : 'Plan changes for this task and its visible descendants.'}</small>
    {!saved && <p role="alert">Could not save this visit.</p>}
    {events.map(event => {
      const title = titles.get(event.itemId);
      const other = relatedId(event);
      const [action, detail] = describe(event, title ?? '', other && titles.get(other));
      return <div key={event.sequence} className="update-entry">
        {title && event.itemId !== task ? <button type="button" className="link" onClick={() => visit(event.itemId)}>{title}</button> : title}
        <div>{action}{event.saves && ` · ${event.saves} saves`}{detail && ' · ' + detail}</div>
        <small>#{event.sequence} · Revision {event.revision}</small>
      </div>;
    })}
    {failed ? <button type="button" onClick={() => { setFailed(false); setRetry(n => n + 1); }}>Retry plan history</button> :
      next === undefined ? <p role="status">Loading…</p> : next ?
        <button type="button" onClick={() => { setBefore(next); setNext(undefined); }}>Show older changes</button> :
        !events.length && <p role="status">No matching plan changes.</p>}
  </>;
}

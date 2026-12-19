import { useEffect, useState } from 'react';
import type { historyPage, Journal } from '../follow/recent.js';
import { ChangeVisual } from './ChangeVisual';
import { TreeHistory, type HistoryTarget } from './TreeHistory';

type Filter = Journal | 'since' | 'tree';
type Page = ReturnType<typeof historyPage>;

function Updates({ space, task, journal }: { space: string; task: string; journal: Journal }) {
  const [items, setItems] = useState<Page['items']>([]);
  const [before, setBefore] = useState<number>();
  const [next, setNext] = useState<number | null>();
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const c = new AbortController();
    const path = '/api/spaces/' + space + '/items/' + task + '/updates/' + journal;
    void fetch(path + (before ? '?before=' + before : ''), {
      signal: AbortSignal.any([c.signal, AbortSignal.timeout(10000)]), cache: 'no-store',
    }).then(async response => {
      if (!response.ok) throw Error();
      const page: Page = await response.json();
      if (!Array.isArray(page?.items)) throw Error();
      if (c.signal.aborted) return;
      setItems(previous => before ? [...previous, ...page.items] : page.items);
      setNext(page.before);
    }).catch(() => { if (!c.signal.aborted) setFailed(true); });
    return () => c.abort();
  }, [space, task, journal, before, retry]);
  return <>
    {items.map(entry => <div key={entry.cursor} className="update-entry">
      <ChangeVisual detail={entry} />
      {(entry.kind === 'question' || entry.kind === 'instruction') && <div className="receipt-history">
        {Object.entries({ Sent: entry.sentAt, Received: entry.receivedAt,
          Answered: entry.answeredAt, Applied: entry.appliedAt }).map(([label, at]) =>
          typeof at === 'number' && Number.isFinite(new Date(at).getTime()) && <small key={label}>{label} · <time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleString()}</time></small>)}
        {entry.kind === 'question' && !entry.answered ? <small>Waiting for an answer</small> :
          entry.appliedAt === undefined && <small>Application unconfirmed</small>}
      </div>}
      <small>{entry.seen ? 'Seen' : 'Unseen'} · {entry.observedAt !== undefined
        ? 'Observed ' + new Date(entry.observedAt).toLocaleString() : 'Notice #' + entry.cursor}</small>
    </div>)}
    {failed ? <p role="alert">Could not load updates. <button type="button" onClick={() => {
      setFailed(false); setRetry(n => n + 1);
    }}>Retry</button></p> : next === undefined ? <p role="status">Loading…</p> : next ?
      <button type="button" className="secondary" onClick={() => { setNext(undefined); setBefore(next); }}>
        Show older updates
      </button> : !items.length && <p role="status">No matching updates.</p>}
  </>;
}

export function UpdateHistory(target: HistoryTarget) {
  const { space, task } = target;
  const [open, setOpen] = useState(false);
  const [journal, setJournal] = useState<Filter>('work');
  return <details className="update-history" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Past updates</summary>
    {open && <>
      <select aria-label="Update history filter" value={journal} onChange={e => setJournal(e.target.value as Filter)}>
        <option value="work">All work notices</option>
        <option value="since">Since last visit · plan changes</option>
        <option value="tree">Task tree history</option>
        <option value="questions">Needs me · unanswered questions</option>
        <option value="conversations">Conversations</option>
        <option value="pr">Pull requests</option>
      </select>
      {journal === 'tree' || journal === 'since' ? <TreeHistory key={journal} {...target} since={journal === 'since'} /> :
        <Updates key={journal} space={space} task={task} journal={journal} />}
    </>}
  </details>;
}

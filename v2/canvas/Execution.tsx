import { useEffect, useState } from 'react';
import { loadExecution } from './api';
import { filterExecution } from './execution-filter';
import type { Timeline } from '../lab/timeline.js';
import { threadUrl } from '../../web/src/threadlink';
import './execution.css';

const SOURCES = [
  { value: 'all', label: 'All events' },
  { value: 'handoffs', label: 'Handoffs and decisions' },
  { value: 'parent', label: 'Parent' },
  { value: 'worker', label: 'Worker' },
  { value: 'operator', label: 'Operator' },
  { value: 'ledger', label: 'Ledger' },
] as const;

type SourceFilter = (typeof SOURCES)[number]['value'];

export function Execution({ spaceId, itemId, parent }: {
  spaceId: string; itemId: string; parent?: { id: string; title: string };
}) {
  const [source, setSource] = useState<SourceFilter>('all');
  const [machine, setMachine] = useState<{ sequence: number; role: 'parent' | 'worker' }>();
  const [timeline, setTimeline] = useState<Timeline | null>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function refresh() {
      try {
        const result = await loadExecution(spaceId, itemId, controller.signal);
        if (controller.signal.aborted) return;
        setTimeline(result);
        setFailed(false);
      } catch {
        if (controller.signal.aborted) return;
        setFailed(true);
      }
      timer = window.setTimeout(refresh, 2000);
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [spaceId, itemId]);

  // Mounted only while its activity view is showing, so the poll stops when the view is hidden.
  if (failed) return <small role="status">Execution history unavailable. Retrying…</small>;
  if (timeline === undefined) return <p role="status">Loading…</p>;
  if (!timeline) return <p role="status">No run recorded yet.</p>;
  const { events, context } = timeline;
  const visible = source === 'handoffs'
    ? events.filter(event => ['record-dispatch', 'deliver', 'blocked', 'decide', 'revoke'].includes(event.action))
    : filterExecution(events, source);
  const selectedSource = SOURCES.find(option => option.value === source) ?? SOURCES[0];
  const link = context?.thread && threadUrl({ thread: context.thread, environment: context.worker });
  const actor = (sequence: number, role: 'parent' | 'worker') => context ?
    <button type="button" aria-expanded={machine?.sequence === sequence && machine.role === role}
      onClick={() => setMachine(machine?.sequence === sequence && machine.role === role ? undefined : { sequence, role })}>
      {role === 'parent' ? context.parentName : context.workerName} · {role === 'parent' ? 'Parent' : context.model}
    </button> : role === 'parent' ? 'Parent' : 'Worker';
  const state = events.at(-1)?.state ?? 'approved';
  return <div className="execution">
    <strong className="execution-summary">Execution · {state[0].toUpperCase() + state.slice(1)} · {events.length} {events.length === 1 ? 'event' : 'events'}</strong>
    <small>Run {timeline.run.slice(0, 8)} · Local time</small>
    <div className="execution-links">
      {link && <a href={link}>Open worker in T3 ↗</a>}
    </div>
    <details className="execution-ids">
      <summary>Technical IDs</summary>
      <div>Run <code>{timeline.run}</code></div>
      <div>Task <code>{itemId}</code></div>
      {parent && <div>Parent task <code>{parent.id}</code></div>}
      {context && <>
        <div>{context.parentName} <code>{context.parent}</code></div>
        <div>{context.workerName} <code>{context.worker}</code></div>
        {context.thread && <div>Worker thread <code>{context.thread}</code></div>}
      </>}
    </details>
    <div className="execution-filter">
      <select
        aria-label="Execution source"
        value={source}
        onChange={event => {
          setSource(event.target.value as SourceFilter);
          setMachine(undefined);
        }}
      >
        {SOURCES.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
      <span className="execution-count" aria-live="polite" aria-atomic="true">
        Showing {visible.length} of {events.length} {events.length === 1 ? 'event' : 'events'}
      </span>
    </div>
    {visible.length ? <ol>{visible.map(event => {
      const date = new Date(event.at);
      return <li key={event.sequence}>
        <time dateTime={date.toISOString()} title={date.toLocaleString()}>{date.toLocaleTimeString([], { hour12: false })}</time>
        <div>
          <div className="execution-source">
            {event.source === 'parent' || event.source === 'worker' ? actor(event.sequence, event.source) :
              event.source === 'operator' ? 'Operator' : 'Ledger'}
            {event.action === 'record-dispatch' && <> → {actor(event.sequence, 'worker')}</>}
            {['deliver', 'blocked'].includes(event.action) && <> → {actor(event.sequence, 'parent')}</>}
          </div>
          {context && machine?.sequence === event.sequence && <div className="execution-machine" role="status">
            {machine.role === 'parent' ? context.parentName : context.workerName + ' · ' + context.provider + ' · ' + context.model}
            <code>{context[machine.role]}</code>
          </div>}
          {event.action === 'progress' && event.publicNote ? null : event.label}
          {event.commit && <> <code title={event.commit}>{event.commit.slice(0, 8)}</code></>}
          {event.publicNote && <div>{event.publicNote}</div>}
          {event.action === 'decide' && (event.reviewed ? <details className="execution-review">
            <summary>Reviewed head <code>{event.reviewed.head.slice(0, 10)}</code></summary>
            <div>Parent reported tests · {event.reviewed.tests === 'not-run' ? 'Not run' : event.reviewed.tests ?? 'Unknown'}</div>
            <div>Open issues · {event.reviewed.openIssues ?? 'Unknown'}</div>
            <div>Diff · {event.reviewed.files} {event.reviewed.files === 1 ? 'file' : 'files'} · {event.reviewed.bytes} bytes</div>
            <div>Base <code>{event.reviewed.base}</code></div>
            <div>Head <code>{event.reviewed.head}</code></div>
            <div>Patch SHA-256 <code>{event.reviewed.digest}</code></div>
          </details> : <small>Review evidence unavailable</small>)}
        </div>
      </li>;
    })}</ol> : <div className="execution-empty">
      <p role="status">
        {source === 'all' ? 'No execution events yet.' : source === 'handoffs' ? 'No handoffs or decisions yet.' : `No ${selectedSource.label.toLowerCase()} events in this run.`}
      </p>
      {source !== 'all' && <button type="button" onClick={() => { setSource('all'); setMachine(undefined); }}>Show all</button>}
    </div>}
  </div>;
}

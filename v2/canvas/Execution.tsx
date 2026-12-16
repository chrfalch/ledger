import { useEffect, useState } from 'react';
import { loadExecution } from './api';
import type { Timeline } from '../lab/timeline.js';
import './execution.css';

export function Execution({ spaceId, itemId }: { spaceId: string; itemId: string }) {
  const [timeline, setTimeline] = useState<Timeline | null>(null);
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

  if (failed) return <small>Execution history unavailable. Retrying…</small>;
  if (!timeline) return null;
  const { events } = timeline;
  const state = events.at(-1)?.state ?? 'approved';
  return <details className="execution">
    <summary>Execution · {state[0].toUpperCase() + state.slice(1)} · {events.length} {events.length === 1 ? 'event' : 'events'}</summary>
    <small>Run {timeline.run.slice(0, 8)} · Local time</small>
    <ol>{events.map(event => {
      const date = new Date(event.at);
      return <li key={event.sequence}>
        <time dateTime={date.toISOString()} title={date.toLocaleString()}>{date.toLocaleTimeString([], { hour12: false })}</time>
        <span><small>{event.source}</small>{event.label}{event.commit && <> <code>{event.commit.slice(0, 8)}</code></>}</span>
      </li>;
    })}</ol>
  </details>;
}

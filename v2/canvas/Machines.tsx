import { useEffect, useState } from 'react';
import type { Fleet } from '../server/fleet.js';
import { advise, freshness } from '../placement/advice.js';
import { loadFleet } from './api';
import { Icon } from './icons';

function age(ms: number) {
  if (ms < -1000) return 'Clock ahead';
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return seconds + 's ago';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
  return Math.floor(seconds / 86400) + 'd ago';
}

export function Machines({ close }: { close: () => void }) {
  const [feed, setFeed] = useState<{ fleet: Fleet; now: number } | 'error'>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function poll() {
      try {
        if (document.hidden) return;
        const fleet = await loadFleet(AbortSignal.any([signal, AbortSignal.timeout(8000)]));
        if (!signal.aborted) setFeed({ fleet, now: Date.now() });
      } catch {
        if (!signal.aborted) setFeed('error');
      } finally {
        if (!signal.aborted) timer = window.setTimeout(poll, 2000);
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  return <aside className="drawer machines" aria-labelledby="machines-heading"
    onKeyDown={event => { if (event.key === 'Escape') close(); }}>
    <header>
      <div>
        <h2 id="machines-heading">Machines</h2>
        <p>Last seen · Stale after 60s</p>
      </div>
      <button autoFocus title="Close machines" onClick={close}><Icon name="close" /></button>
    </header>
    <div className="drawer-body">
      {!feed ? <p role="status">Loading machines…</p> :
        feed === 'error' ? <p role="status">Machine feed unavailable. Retrying…</p> :
        <Snapshot {...feed} />}
    </div>
  </aside>;
}

function Snapshot({ fleet: { machines, events }, now }: { fleet: Fleet; now: number }) {
  const advice = advise(machines, now);
  const recent = events.toSorted((a, b) => b.at - a.at).slice(0, 8);
  if (!machines.length && !recent.length) return <p role="status">No machine feed yet.</p>;
  return <>
    {!machines.length ? <p>No machines reported.</p> :
      <section className="machine-advice" aria-label="Placement suggestion">
        <h3>Next Codex task</h3>
        <strong>{advice.picks.join(' or ') || 'No suggestion yet'}</strong>
        <p>{advice.reason}</p>
        <p>Preview only · Repository access and runtime requirements unchecked.</p>
      </section>}
    <ul>
      {machines.map(({ id, lastSeen, capabilities, runningTasks, subscriptionRemaining }, index) => {
        const elapsed = now - lastSeen;
        const status = freshness(lastSeen, now);
        const current = status === 'current';
        return <li key={id}>
          <div className="machine-line">
            <strong>{id}</strong>
            <span className={current ? undefined : 'stale'}>
              {status === 'stale' ? 'Stale · ' : current ? 'Reporting · ' : ''}{age(elapsed)}
            </span>
          </div>
          <p>{capabilities.length ? capabilities.map(c => c === 'neon.completed.24h' ? 'Neon completed a run in the last 24h' :
            c === 'codex.quota' ? 'Codex CLI' : c).join(' · ') : 'No capabilities reported'}</p>
          <div className="machine-metrics">
            <span>Active T3 runs <b>{current && runningTasks !== null ? runningTasks : 'Unknown'}</b></span>
            <span>Codex quota left <b>{!current || subscriptionRemaining === null ? 'Unknown' : subscriptionRemaining + '%'}</b></span>
          </div>
          {advice.rows[index].reason && <p>{advice.rows[index].reason}</p>}
        </li>;
      })}
    </ul>
    <h3>Recent activity</h3>
    {!recent.length && <p>No recent activity.</p>}
    <ol>
      {recent.map(({ id, at, from, to, state }) => <li className="machine-line" key={`${id}:${at}:${state}`}>
        <span>{from} → {to}</span>
        <span><b>{state}</b> · {age(now - at)}</span>
      </li>)}
    </ol>
  </>;
}

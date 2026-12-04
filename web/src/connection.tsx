import { useEffect, useId, useState, type ReactNode } from 'react';
import type { Connection, LiveBoards } from './events.ts';
import { elapsed } from './live.ts';

const STATUS_TEXT: Record<Connection, string> = {
  connecting: 'Connecting',
  live: 'Connected',
  reconnecting: 'Reconnecting',
  lost: 'Connection lost',
};

/** The time now, moving every second only while `ticking`, so a closed card keeps no timer. */
function useNow(ticking: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

type Live = Pick<LiveBoards, 'connection' | 'server' | 'updated' | 'changedAt'>;

function ConnectionCard({ id, open, live: { connection, server, updated, changedAt } }: { id: string; open: boolean; live: Live }) {
  const now = useNow(open);
  const ago = (time: number) => `${elapsed(now - time)} ago`;
  const serverText = [location.host, server && `pid ${server.pid}`, server && `up ${elapsed(now - Date.parse(server.startedAt))}`].filter(Boolean).join(' · ');
  return (
    <div className="connection-card" id={id} role="tooltip">
      <dl>
        <Row label="Status">
          <span className={`connection-${connection}`}>{STATUS_TEXT[connection]}</span>
        </Row>
        <Row label="Server">{serverText}</Row>
        {changedAt && <Row label="Last change">{[ago(changedAt.getTime()), [...updated].sort().join(', ')].join(' · ')}</Row>}
      </dl>
    </div>
  );
}

/** A dot before the repo name for the stream from `ledger serve`, with a card of the server's state on hover or focus. */
export function ConnectionDot({ live }: { live: Live }) {
  const cardId = useId();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <div
      className="connection"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <span className={`connection-dot ${live.connection}`} role="status" tabIndex={0} aria-label={STATUS_TEXT[live.connection]} aria-describedby={cardId} />
      <ConnectionCard id={cardId} open={hovered || focused} live={live} />
    </div>
  );
}

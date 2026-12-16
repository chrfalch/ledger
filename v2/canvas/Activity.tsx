import { useEffect, useMemo, useRef, useState } from 'react';
import type { ActivityEntry, ActivityPage, SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import { loadActivity, Rejected } from './api';
import { Icon } from './icons';

function relatedId(event: ActivityEntry) {
  if ('childId' in event) return event.childId;
  if ('dependsOn' in event) return event.dependsOn;
}

function describe(event: ActivityEntry, current: string, related?: string): [string, string?] {
  switch (event.action) {
    case 'create':
      return [`Created ${event.kind}`, event.title !== current ? event.title : undefined];
    case 'set-requirements': return ['Updated start requirements'];
    case 'rename':
      return event.title === current ? [`Renamed ${event.kind}`] : ['Renamed to', event.title];
    case 'promote':
      return ['Promoted idea to task', event.title !== current ? event.title : undefined];
    case 'create-row':
    case 'edit-row':
      return [event.action === 'create-row' ? 'Added subtask' : 'Edited subtask',
        `${event.title} · ${event.completed ? 'Done' : 'Open'}`];
    case 'promote-row':
      return ['Promoted subtask to child task', related];
    case 'add-dependency':
      return ['Added prerequisite', related];
    case 'remove-dependency':
      return ['Removed prerequisite', related];
  }
}

type Feed = ActivityPage & { status: 'loading' | 'ready' | 'error' | 'stale' };

export function Activity({ view, viewTag, close, jump, refresh }: {
  view: SpaceView;
  viewTag: string;
  close: () => void;
  jump: (id: string) => void;
  refresh: () => void;
}) {
  const cards = useMemo(() => {
    const visible = visibleTaskIds(view.entries);
    return new Map(view.entries.filter(({ item }) => item.kind === 'idea' || visible.has(item.id))
      .map(({ item }) => [item.id, item]));
  }, [view]);
  const [feed, setFeed] = useState<Feed>({ status: 'loading', entries: [] });
  const list = useRef<HTMLOListElement>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const { status, entries, nextBefore } = feed;

  useEffect(() => {
    if (status !== 'loading') return;
    const controller = new AbortController();
    const { signal } = controller;
    void loadActivity(view.space.id, viewTag, signal, nextBefore).then(page => {
      if (signal.aborted) return;
      if (page.entries.some(event => {
        const other = relatedId(event);
        return !cards.has(event.itemId) || (other !== undefined && !cards.has(other));
      })) {
        setFeed({ status: 'stale', entries: [] });
        return;
      }
      setFeed({ status: 'ready', entries: [...entries, ...page.entries], nextBefore: page.nextBefore });
    }, error => {
      if (signal.aborted) return;
      setFeed(error instanceof Rejected ? { status: 'stale', entries: [] } : { ...feed, status: 'error' });
    });
    return () => controller.abort();
  }, [feed, view, viewTag, cards]);

  // Retry and Load older disappear while pending. Keep keyboard focus in the panel.
  const focusIndex = useRef<number | undefined>(undefined);
  function loadMore() {
    focusIndex.current = entries.length;
    message.current?.focus();
    setFeed({ ...feed, status: 'loading' });
  }
  useEffect(() => {
    if (status === 'ready' && focusIndex.current !== undefined) {
      if (document.activeElement === message.current) {
        list.current?.querySelectorAll('button')[focusIndex.current]?.focus();
      }
      focusIndex.current = undefined;
    }
  }, [status]);

  return <aside className="drawer activity" aria-labelledby="activity-heading"
    onKeyDown={event => { if (event.key === 'Escape') close(); }}>
    <header>
      <div>
        <h2 id="activity-heading">Space activity</h2>
        <p>Visible cards · Newest first</p>
      </div>
      <button autoFocus title="Close activity" onClick={close}><Icon name="close" /></button>
    </header>
    <div className="drawer-body">
      {entries.length > 0 && <ol ref={list}>
        {entries.map(event => {
          const item = cards.get(event.itemId)!;
          const related = relatedId(event);
          const [action, detail] = describe(event, item.title, related && cards.get(related)?.title);
          return <li key={event.sequence}>
            <button className={item.kind} onClick={() => jump(item.id)} title={`Jump to ${item.title}`}
              aria-label={`Jump to ${item.title} · ${action}${detail ? ` · ${detail}` : ''}`}>
              <span className="activity-icon"><Icon name={item.kind} /></span>
              <span className="activity-copy">
                <strong>{item.title}</strong>
                <span>{action}</span>
                {detail && <span className="activity-detail">{detail}</span>}
              </span>
              <Icon name="unfold" />
            </button>
          </li>;
        })}
      </ol>}
      <div className="activity-footer">
        <p ref={message} role="status" tabIndex={-1}>
          {status === 'loading' && 'Loading activity…'}
          {status === 'ready' && !entries.length && 'No recorded changes for the visible cards.'}
          {status === 'error' && 'Could not load activity.'}
          {status === 'stale' && 'This space has changed. Refresh the canvas to see its latest activity.'}
        </p>
        {status === 'stale' && <button autoFocus className="secondary" onClick={refresh}>Refresh canvas</button>}
        {(status === 'error' || (status === 'ready' && nextBefore !== undefined)) &&
          <button autoFocus={status === 'error'} className="secondary" onClick={loadMore}>
            {status === 'error' ? 'Retry' : 'Load older'}
          </button>}
      </div>
    </div>
  </aside>;
}

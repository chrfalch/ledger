import { useEffect, useMemo, useRef, useState } from 'react';
import type { ActivityEntry, ActivityPage, SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import { isNewActivity, readCheckpoint, resetCheckpoint, writeCheckpoint } from './activity-checkpoint';
import { loadActivity, Rejected } from './api';
import { Icon } from './icons';
import './plan-history.css';

export function relatedId(event: ActivityEntry) {
  if ('childId' in event) return event.childId;
  if ('parentId' in event) return event.parentId;
  if ('dependsOn' in event) return event.dependsOn;
}

export function describe(event: ActivityEntry, current: string, related?: string): [string, string?] {
  switch (event.action) {
    case 'create':
      return [`Created ${event.kind}`, event.title !== current ? event.title : undefined];
    case 'set-step': return ['Updated workflow step'];
    case 'set-container': return ['Updated parent role'];
    case 'set-requirements': return ['Updated start requirements'];
    case 'set-description': return ['Updated description'];
    case 'rename':
      return event.title === current ? [`Renamed ${event.kind}`] : ['Renamed to', event.title];
    case 'promote':
      return ['Promoted idea to task', event.title !== current ? event.title : undefined];
    case 'reparent':
      return ['Moved under parent', related];
    case 'create-row':
    case 'edit-row':
      return [event.action === 'create-row' ? 'Added subtask' : 'Edited subtask',
        `${event.title} · ${event.completed ? 'Done' : 'Open'}`];
    case 'delete-row':
      return ['Removed subtask', event.title];
    case 'promote-row':
      return ['Promoted subtask to child task', related];
    case 'add-dependency':
      return ['Added prerequisite', related];
    case 'remove-dependency':
      return ['Removed prerequisite', related];
  }
}

type Feed = ActivityPage & { status: 'loading' | 'ready' | 'error' | 'stale' };

export function PlanHistory({ view, viewTag, close, jump, refresh, showLog }: {
  view: SpaceView;
  viewTag: string;
  close: () => void;
  jump: (id: string) => void;
  refresh: () => void;
  showLog: () => void;
}) {
  const cards = useMemo(() => {
    const visible = visibleTaskIds(view.entries);
    return new Map(view.entries.filter(({ item }) => item.kind === 'idea' || visible.has(item.id))
      .map(({ item }) => [item.id, item]));
  }, [view]);
  const spaceId = view.space.id;
  const [feed, setFeed] = useState<Feed>({ status: 'loading', entries: [] });
  // Activity remounts with the space view tag. Opening it only reads storage.
  const [checkpoint, setCheckpoint] = useState(() => readCheckpoint(spaceId));
  const [checkpointNotice, setCheckpointNotice] = useState<{ text: string; error?: boolean }>();
  const list = useRef<HTMLOListElement>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const markButton = useRef<HTMLButtonElement>(null);
  const resetButton = useRef<HTMLButtonElement>(null);
  const checkpointStatus = useRef<HTMLParagraphElement>(null);
  const pendingFocus = useRef<'reset' | 'mark' | undefined>(undefined);
  const { status, entries, nextBefore } = feed;

  // Pages arrive newest first. A folded or unloaded event has no visible boundary.
  const newestSequence = entries[0]?.sequence;
  const checkedIndex = checkpoint === null ? -1 : entries.findIndex(event => event.sequence === checkpoint);
  const hasNew = newestSequence !== undefined && isNewActivity(newestSequence, checkpoint);
  const canMarkChecked = status === 'ready'
    && newestSequence !== undefined
    && (checkpoint === null || newestSequence > checkpoint);

  function markChecked() {
    if (status !== 'ready' || newestSequence === undefined) return;
    if (checkpoint !== null && newestSequence <= checkpoint) return;
    const saved = writeCheckpoint(spaceId, newestSequence);
    if (saved === null) {
      setCheckpointNotice({ text: 'Could not save checkpoint in this browser.', error: true });
      return;
    }
    if (document.activeElement === markButton.current) pendingFocus.current = 'reset';
    setCheckpoint(saved);
    setCheckpointNotice({ text: saved > newestSequence
      ? 'A newer checkpoint is already saved.' : 'Marked visible activity as checked.' });
  }

  function clearCheckpoint() {
    if (checkpoint === null) return;
    if (!resetCheckpoint(spaceId)) {
      setCheckpointNotice({ text: 'Could not reset checkpoint in this browser.', error: true });
      return;
    }
    if (document.activeElement === resetButton.current) pendingFocus.current = 'mark';
    setCheckpoint(null);
    setCheckpointNotice({ text: 'Checkpoint reset.' });
  }

  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = undefined;
    if (target === 'reset') {
      resetButton.current?.focus({ preventScroll: true });
    } else if (markButton.current && !markButton.current.disabled) {
      markButton.current.focus({ preventScroll: true });
    } else {
      checkpointStatus.current?.focus({ preventScroll: true });
    }
  }, [checkpoint]);

  useEffect(() => {
    if (status !== 'loading') return;
    const controller = new AbortController();
    const { signal } = controller;
    void loadActivity(spaceId, viewTag, signal, nextBefore).then(page => {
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
  }, [feed, spaceId, viewTag, cards]);

  // Retry and Load older disappear while pending. Keep keyboard focus in the panel.
  const focusIndex = useRef<number | undefined>(undefined);
  function loadMore() {
    focusIndex.current = entries.length;
    pendingFocus.current = undefined;
    setCheckpointNotice(current => current?.error ? current : undefined);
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

  const checkpointSummary = checkpointNotice?.text ?? (
    checkpoint === null
      ? 'Mark the latest change in this space on this browser.'
      : status === 'ready' && entries.length > 0
        ? hasNew
          ? 'New changes since your last check.'
          : 'No new changes in the loaded activity.'
        : 'Checkpoint active for this space.'
  );
  const boundary = (
    <div className="activity-boundary" role="separator" aria-label="Checked up to here">
      <span>Checked up to here</span>
    </div>
  );

  return <aside className="drawer plan-history" aria-labelledby="activity-heading"
    onKeyDown={event => { if (event.key === 'Escape') close(); }}>
    <header>
      <div>
        <h2 id="activity-heading">Space activity</h2>
        <p>Visible cards · Newest first</p>
      </div>
      <button className="secondary" onClick={showLog}>Raw log</button>
      <button autoFocus title="Close activity" onClick={close}><Icon name="close" /></button>
    </header>
    <div className="activity-controls">
      <div className="activity-control-actions">
        <button ref={markButton} type="button" className="secondary" disabled={!canMarkChecked} onClick={markChecked}>
          Mark as checked
        </button>
        {checkpoint !== null && <button ref={resetButton} type="button" className="secondary" onClick={clearCheckpoint}>
          Reset checkpoint
        </button>}
      </div>
      <p ref={checkpointStatus} className={checkpointNotice?.error ? 'activity-checkpoint-status error' : 'activity-checkpoint-status'}
        role="status" tabIndex={-1}>
        {checkpointSummary}
      </p>
    </div>
    <div className="drawer-body">
      {checkedIndex === 0 && boundary}
      {entries.length > 0 && <ol ref={list}>
        {entries.map((event, index) => {
          const item = cards.get(event.itemId)!;
          const related = relatedId(event);
          const [action, detail] = describe(event, item.title, related && cards.get(related)?.title);
          const isNew = isNewActivity(event.sequence, checkpoint);
          const atBoundary = checkedIndex > 0 && index === checkedIndex;
          const beforeBoundary = checkedIndex > 0 && index === checkedIndex - 1;
          const classes = [
            isNew && 'activity-new',
            atBoundary && 'activity-at-checkpoint',
            beforeBoundary && 'activity-before-checkpoint',
          ].filter(Boolean).join(' ') || undefined;
          return <li key={event.sequence} className={classes}>
            {atBoundary && boundary}
            <button className={item.kind} onClick={() => jump(item.id)} title={`Jump to ${item.title}`}
              aria-label={`${isNew ? 'New · ' : ''}Jump to ${item.title} · ${action}${detail ? ` · ${detail}` : ''}`}>
              <span className="activity-icon"><Icon name={item.kind} /></span>
              <span className="activity-copy">
                <span className="activity-heading">
                  <strong>{item.title}</strong>
                  {isNew && <span className="activity-new-badge">New</span>}
                </span>
                <span>{action}{event.saves && ` · ${event.saves} saves`}</span>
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

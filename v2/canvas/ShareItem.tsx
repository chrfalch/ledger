import { useEffect, useState } from 'react';
import type { Space } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import { loadPlacements, shareItem, type SpacePlacement } from './api';
import './share.css';

export function ShareItem({ spaces, source, itemId, disabled, save }: {
  spaces: Space[];
  source: string;
  itemId: string;
  disabled: boolean;
  save: (commands: FixtureCommand[]) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [targets, setTargets] = useState<Map<string, SpacePlacement>>();
  const [failed, setFailed] = useState(false);

  // A save or rejected command refreshes the space list. Read the destination
  // revisions again without losing the open sheet or any drafts inside it.
  useEffect(() => {
    setTargets(undefined);
    setFailed(false);
    if (!expanded) return;
    const controller = new AbortController();
    const { signal } = controller;
    loadPlacements(source, itemId, signal).then(rows => {
      if (!signal.aborted) setTargets(new Map(rows.map(row => [row.spaceId, row])));
    }).catch(() => {
      if (!signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [source, itemId, spaces, expanded, attempt]);

  const destinations = spaces.filter(space => space.id !== source);
  return <details className="share-item" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>Share across spaces</summary>
    <p>Edits appear in every space. Each space keeps its own layout and bookmarks.</p>
    {!destinations.length ? <p>Create another space to share this item.</p> :
      failed ? <p role="alert">Could not load placements.
        <button disabled={disabled} onClick={() => setAttempt(value => value + 1)}>Retry</button>
      </p> : !targets ? <p role="status">Loading spaces…</p> :
      <ul aria-live="polite">{destinations.map(space => {
        const target = targets.get(space.id);
        const name = spaces.some(other => other.id !== space.id && other.title === space.title)
          ? `${space.title} (${space.id})` : space.title;
        return <li key={space.id}>
          <span>{name}</span>
          {!target ? 'Unavailable' : target.placed ? <span>Shared</span> :
            <button className="secondary" disabled={disabled} aria-label={`Share with ${name}`}
              onClick={() => save([shareItem(itemId, target)])}>Share</button>}
        </li>;
      })}</ul>}
  </details>;
}

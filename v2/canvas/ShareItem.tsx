import { useEffect, useState } from 'react';
import type { Space } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import { loadPlacements, shareItem, type SpacePlacement } from './api';
import './share.css';

// Mounted while the sheet toolbar's Share action is open. Placements load on mount.
export function ShareItem({ spaces, source, itemId, disabled, save }: {
  spaces: Space[];
  source: string;
  itemId: string;
  disabled: boolean;
  save: (commands: FixtureCommand[]) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [targets, setTargets] = useState<Map<string, SpacePlacement>>();
  const [failed, setFailed] = useState(false);

  // A save or rejected command refreshes the space list. Read the destination
  // revisions again without losing the open sheet or any drafts inside it.
  useEffect(() => {
    setTargets(undefined);
    setFailed(false);
    const controller = new AbortController();
    const { signal } = controller;
    loadPlacements(source, itemId, signal).then(rows => {
      if (!signal.aborted) setTargets(new Map(rows.map(row => [row.spaceId, row])));
    }).catch(() => {
      if (!signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [source, itemId, spaces, attempt]);

  const destinations = spaces.filter(space => space.id !== source);
  return <section className="share-item" aria-labelledby="share-heading">
    <h4 id="share-heading">Share across spaces</h4>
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
  </section>;
}

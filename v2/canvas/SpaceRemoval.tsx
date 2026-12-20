import { useEffect, useRef, useState } from 'react';
import type { Space, SpaceView } from '../core/planning.js';
import { spaceChoices } from './spaceTree';
import { removedSpaces, changeSpace } from './api';

export function SpaceRemoval({ spaces, view, tag, close, done }: {
  spaces: Space[]; view?: SpaceView; tag?: string | null; close: () => void; done: (id?: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [removed, setRemoved] = useState<Space[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const controller = new AbortController();
    if (!view) removedSpaces(controller.signal).then(setRemoved).catch(() => {
      if (!controller.signal.aborted) setError('Could not load removed spaces. Close and try again.');
    });
    return () => { controller.abort(); el.close(); };
  }, [view]);
  async function submit(space: Space) {
    setBusy(true);
    try {
      await changeSpace({ action: view ? 'remove' : 'restore', id: space.id, revision: space.revision, tag });
      done(view ? undefined : space.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Refresh to check the space.');
      setBusy(false);
    }
  }
  const count = view?.entries.length ?? 0;
  const children = view ? spaces.filter(s => s.parentSpaceId === view.space.id) : [];
  const archived = new Set(removed?.map(s => s.id));
  const choices = removed ? spaceChoices([...spaces.filter(s => !archived.has(s.id)), ...removed]) : [];
  return <dialog className="space-removal" ref={dialog} aria-labelledby="removal-heading"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <h2 id="removal-heading">{view ? <>Remove “{view.space.title}”?</> : 'Removed spaces'}</h2>
    {view ? <>
      {children.length > 0 && <p role="alert">Move or remove child spaces first. This space contains {children.map(s => s.title).join(', ')}.</p>}
      <p>{count} {count === 1 ? 'item' : 'items'} in this space. Shared items stay in their other spaces.</p>
      <p>Restore this space from the space menu to bring back its items, history and layout.</p>
    </> : !removed ? !error && <p>Loading…</p> : removed.length === 0 ? <p>No removed spaces.</p> :
      choices.filter(row => archived.has(row.space.id)).map(({space, label}) => <div key={space.id}><span>{label}
        {space.parentSpaceId && archived.has(space.parentSpaceId) && <small> · Restore the parent first</small>}</span>
        <button className="secondary" disabled={busy || (!!space.parentSpaceId && archived.has(space.parentSpaceId))} aria-label={'Restore ' + label}
          onClick={() => submit(space)}>Restore</button></div>)}
    {error && <p role="alert">{error}</p>}
    <footer><button className="secondary" disabled={busy} onClick={close}>{view ? 'Cancel' : 'Close'}</button>
      {view && <button className="danger" disabled={busy || !tag || children.length > 0} onClick={() => submit(view.space)}>Remove space</button>}
    </footer>
  </dialog>;
}
